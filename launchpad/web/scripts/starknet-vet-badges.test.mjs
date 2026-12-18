// "Vetted by STARKPad team" + "SAFU" (owner 2026-12-07): both on every team-vetted token, hidden by ANY red flag
// (look-alike, not effectively locked, failed token check); vetted upcoming (TEK & Soon) entries: an owner-signed
// toggle, sorted first, carried over at launch ONLY to the contract address the owner linked (never name or ticker).
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (specifier === "next/server") return nextResolve("next/server.js", context);
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const src = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sn-vet-badges-"));
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "", STARKNET_RPC_URL: "" });
delete process.env.VERCEL;
process.chdir(TMP);
globalThis.fetch = async () => new Response("offline", { status: 503 });

const B = await import("../lib/starknet/vetBadges.ts");
const K = await import("../lib/starknet/tek.ts");
const S = await import("../lib/server/starknet/tek.ts");

test("badges: vetted and no flag -> shown; any flag set -> hidden (flags win)", () => {
  assert.equal(B.vetBadgesOn(true), true);
  assert.equal(B.vetBadgesOn(true, { lpLock: "locked" }), true);
  assert.equal(B.vetBadgesOn(true, { lpLock: "unknown", lookalike: "", checkFailed: false }), true);
  assert.equal(B.vetBadgesOn(false), false);
  assert.equal(B.vetBadgesOn(null, {}), false);
  assert.equal(B.vetBadgesOn(true, { lookalike: true }), false);
  assert.equal(B.vetBadgesOn(true, { lookalike: "STARKPAD" }), false);
  assert.equal(B.vetBadgesOn(true, { lpLock: "not-effective" }), false);
  assert.equal(B.vetBadgesOn(true, { checkFailed: true }), false);
  assert.equal(B.vetBadgesOn(true, { lookalike: "ETH", lpLock: "not-effective", checkFailed: true }), false);
  assert.equal(B.SAFU_TIP, "Reviewed by the STARKPad team: contract, liquidity lock and team checked. Not financial advice.");
  assert.equal(B.VETTED_TEAM_LABEL, "Vetted by STARKPad team");
});

test("badges wired on boards, search, token page and TEK & Soon; flags passed; brand not uppercased; no emojis", () => {
  const vb = src("components/starknet/VetBadges.tsx");
  assert.match(vb, /if \(!vetBadgesOn\(vetted, \{ \.\.\.flags, lookalike \}\)\) return null;/);
  assert.doesNotMatch(vb.slice(vb.indexOf("data-vetted-team"), vb.indexOf("data-safu")), /uppercase/, "STARKPad keeps its spelling");
  assert.match(src("components/starknet/LaunchBoard.tsx"), /<VetBadges vetted=\{!!teamVet\}[^>]*lpLock=\{l\.lpLock\}/);
  assert.match(src("components/starknet/TerminalBoard.tsx"), /<VetBadges vetted lookalike=\{boardRowLookalike\(r\)\} lpLock=\{r\.lpLock\} \/>/);
  assert.match(src("components/starknet/DiscoverSections.tsx"), /<VetBadges vetted=\{!!vet\}[^>]*lpLock=\{r\.lpLock\}/);
  assert.match(src("components/starknet/TokenSearch.tsx"), /<VetBadges vetted=\{!!vet\}[^>]*lookalike=\{h\.lookalike \|\| undefined\} lpLock=\{lpLock\}/);
  assert.match(src("app/(site)/terminal/[address]/page.tsx"), /<VetBadges vetted=\{!!teamVet\}[^>]*lpLock=\{d\.starknetLaunch\?\.lpLock\} checkFailed=\{!snCheck\.data\}/);
  const tek = src("components/starknet/TekSoonPanel.tsx");
  assert.match(tek, /<VetBadges vetted=\{!!s\.vetted\}/);
  assert.match(tek, /<VetBadges vetted r=\{\{ token: v\.token/);
  for (const f of ["components/starknet/VetBadges.tsx", "lib/starknet/vetBadges.ts", "components/owner/OwnerStarknetSoon.tsx"]) {
    assert.doesNotMatch(src(f), /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, f);
    assert.doesNotMatch(src(f), /Pad|StarkPad\b|Starkpad\b/, `${f}: brand is STARKPad`);
  }
});

test("Soon toggle: `vetted` is part of the signed entry; unvetted entries hash as before; owner-only write", async () => {
  const e = { id: "orbit", name: "Orbit", description: "", website: "", x: "", telegram: "", expected: "", token: "" };
  assert.equal("vetted" in K.cleanSoon(e), false, "absent unless set");
  assert.equal(K.cleanSoon({ ...e, vetted: "yes" }).vetted, undefined, "only a real true");
  assert.equal(K.cleanSoon({ ...e, vetted: true }).vetted, true);
  const d0 = K.soonTypedData("orbit", K.cleanSoon(e), 1).message.digest;
  assert.equal(K.soonTypedData("orbit", K.cleanSoon({ ...e, vetted: false }), 1).message.digest, d0, "unvetted digest unchanged");
  assert.notEqual(K.soonTypedData("orbit", K.cleanSoon({ ...e, vetted: true }), 1).message.digest, d0, "the toggle is signed");

  let now = 1_800_000_000_000;
  const deps = (ok) => ({ now: () => now, verify: async () => ok });
  await assert.rejects(S.setSoon({ entry: { ...e, vetted: true }, at: now, signature: ["0x1"] }, deps(false)), (x) => x.status === 403, "only STARKPad's owner");
  await S.setSoon({ entry: e, at: now, signature: ["0x1"] }, deps(true));
  now += 1000;
  await S.setSoon({ entry: { ...e, id: "later", name: "Later" }, at: now, signature: ["0x1"] }, deps(true));
  assert.deepEqual((await S.tekFull(async () => null)).soon.map((s) => s.id), ["later", "orbit"], "newest first");
  now += 1000;
  const saved = await S.setSoon({ entry: { ...e, vetted: true }, at: now - 1500, signature: ["0x1"] }, deps(true));
  assert.equal(saved.vetted, true);
  assert.deepEqual((await S.tekFull(async () => null)).soon.map((s) => [s.id, !!s.vetted]), [["orbit", true], ["later", false]], "vetted upcoming first");
  const owner = src("components/owner/OwnerStarknetSoon.tsx");
  assert.match(owner, /data-soon-vetted-toggle/);
  assert.match(owner, /data-soon-vet/);
});

test("sortSoon: vetted first, then newest", () => {
  const l = [{ id: "a", at: 3 }, { id: "b", at: 1, vetted: true }, { id: "c", at: 2, vetted: true }, { id: "d", at: 4 }];
  assert.deepEqual(K.sortSoon(l).map((x) => x.id), ["c", "b", "d", "a"]);
});

test("carry-over: only the linked contract address, never name or ticker; explicit marks and the delay win", () => {
  const T = "0x0123abc";
  const soon = [
    { id: "p1", name: "Orbit", description: "", website: "", x: "", telegram: "", expected: "", token: T, vetted: true, at: 10 },
    { id: "p2", name: "Nova", description: "", website: "", x: "", telegram: "", expected: "", token: "", vetted: true, at: 10 }, // no address: nothing
    { id: "p3", name: "Plain", description: "", website: "", x: "", telegram: "", expected: "", token: "0x999", at: 10 }, // not vetted
    { id: "p4", at: 11, removed: true },
  ];
  assert.deepEqual(K.soonCarryOver(soon, {}), { "0x123abc": { note: "" } }, "same felt, any spelling");
  // a token named / tickered like the project but at another address never inherits it
  const out = K.soonCarryOver(soon, {});
  assert.equal(Object.keys(out).some((k) => k !== "0x123abc"), false);
  assert.equal(K.soonCarryOver([{ ...soon[0], token: "0x0" }], {})["0x0"], undefined, "zero address never");
  // an explicit vetting-list mark (vetted or removed) wins over the carry-over
  assert.deepEqual(K.soonCarryOver(soon, { "0x000123ABC": { vetted: false, note: "", at: 20 } }), {});
  // the holders-first delay applies
  assert.deepEqual(K.soonCarryOver(soon, {}, () => false), {});
  // server: vettedMap merges it, from the same KV key the Soon store writes
  const v = src("lib/server/starknet/vetting.ts");
  assert.match(v, /soonCarryOver\(Object\.values\(soon\.v \?\? \{\}\), got\.v \?\? \{\}, \(at\) => vetVisible\(at, false, now, hours\)\)/);
  assert.equal(/SOON_KEY_FOR_CARRY = "([^"]+)"/.exec(v)[1], S.SOON_KEY);
});

test("carried-over token: the usual flags still hide the badges", () => {
  const carried = K.soonCarryOver([{ id: "p1", name: "Orbit", description: "", website: "", x: "", telegram: "", expected: "", token: "0xabc", vetted: true, at: 1 }], {});
  const vetted = !!carried["0xabc"];
  assert.equal(B.vetBadgesOn(vetted), true);
  assert.equal(B.vetBadgesOn(vetted, { lookalike: "STRK" }), false);
  assert.equal(B.vetBadgesOn(vetted, { lpLock: "not-effective" }), false);
  assert.equal(B.vetBadgesOn(vetted, { checkFailed: true }), false);
  // and the board drops not-effectively-locked tokens from the vetted map it serves
  assert.match(src("app/api/starknet/launches/route.ts"), /const vettedShown = vetted \? Object\.fromEntries\(Object\.entries\(vetted\)\.filter\(\(\[t\]\) => !notLocked\.has\(BigInt\(t\)\)\)\) : vetted;/);
});
