// STARKPad board sections (owner 2026-12-07): Utility (vetted first by 24h activity, then unvetted) above Memes, from
// the ONE polled board answer; the vetted list is owner-only (the platform account's SNIP-12 signature, as KYC).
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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sn-vetting-"));
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "", STARKNET_RPC_URL: "" });
delete process.env.VERCEL;
process.chdir(TMP);
globalThis.fetch = async () => new Response("offline", { status: 503 });

const V = await import("../lib/starknet/vetting.ts");
const S = await import("../lib/server/starknet/vetting.ts");
const { V2 } = await import("../lib/starknet/v2.ts");
const KV = await import("../lib/server/kv.ts");
// the owner's own marks only (vettedMap also badges the STARKs Ecosystem tokens: their own test below)
const own = (m) => m && Object.fromEntries(Object.entries(m).filter(([, v]) => v.note !== S.ECOSYSTEM_VET_NOTE));

const row = (i, o = {}) => ({ token: "0x" + (0x100 + i).toString(16), symbol: `T${i}`, ...o });
const act = (vol24Usd, trades24h = 0, holders = null) => ({ activity: { vol24Usd, trades24h, holders } });

test("kind: the recorded one, else a tax over the 2% meme cap proves utility; 0-2% unrecorded reads as meme", () => {
  assert.equal(V.launchKind({ kind: "utility", taxBps: 0 }), "utility");
  assert.equal(V.launchKind({ taxBps: 300 }), "utility");
  assert.equal(V.launchKind({ taxBps: 200 }), "meme");
  assert.equal(V.launchKind({}), "meme");
  assert.equal(V.launchKind({ kind: "meme", taxBps: 0 }), "meme");
});

test("ordering: vetted by 24h volume, then trades, then holders; unknown below a real 0; unvetted utility and memes keep the board order", () => {
  const rows = [
    row(1, { kind: "utility", ...act(50) }),            // unvetted utility
    row(2, { kind: "meme", ...act(9_999) }),            // meme, busiest: still a meme
    row(3, { kind: "utility", ...act(100, 5) }),        // vetted
    row(4, { taxBps: 400, activity: null }),            // vetted, utility by tax, activity unread
    row(5, { kind: "utility", ...act(100, 9) }),        // vetted, same volume, more trades
    row(6, { kind: "meme", ...act(1) }),                // vetted meme: the owner vets it AS utility
    row(7, { taxBps: 500, ...act(1_000_000) }),         // unvetted utility, huge volume: never lifted above vetted
    row(8, { kind: "meme", ...act(0, 0, 40) }),
    row(9, { kind: "utility", ...act(0, 0, 10) }),      // vetted: 0 volume, holders break the tie with row 10
    row(10, { kind: "utility", ...act(0, 0, 3) }),      // vetted
  ];
  const vetted = Object.fromEntries([3, 4, 5, 6, 9, 10].map((i) => ["0x0" + (0x100 + i).toString(16), { note: "ok" }])); // other felt spelling
  const s = V.splitSections(rows, vetted);
  assert.deepEqual(s.vetted.map((r) => r.symbol), ["T5", "T3", "T6", "T9", "T10", "T4"]);
  assert.deepEqual(s.unvetted.map((r) => r.symbol), ["T1", "T7"], "board order, not volume");
  assert.deepEqual(s.memes.map((r) => r.symbol), ["T2", "T8"], "board order");
  // the list is split, never dropped or duplicated
  assert.equal(s.vetted.length + s.unvetted.length + s.memes.length, rows.length);
  // no vetted list (unread / empty): every utility is unvetted, memes unchanged
  const none = V.splitSections(rows, null);
  assert.equal(none.vetted.length, 0);
  assert.deepEqual(none.unvetted.map((r) => r.symbol), ["T1", "T3", "T4", "T5", "T7", "T9", "T10"]);
});

test("owner-only write: the platform account's signature over (token, vetted, note digest, at); any other signer is 403", async () => {
  const T = "0x0" + "ab".repeat(31);
  const launch = async (t) => (BigInt(t) === BigInt(T) ? { token: "0x" + BigInt(T).toString(16).padStart(64, "0"), symbol: "UTIL", version: 2 } : null);
  let now = 1_800_000_000_000;
  const seen = [];
  const deps = (ok) => ({ launch, now: () => now, verify: async (addr, typed, sig) => { seen.push({ addr, typed, sig }); return ok; } });

  await assert.rejects(S.setVetted({ token: T, vet: true, note: "x", at: now, signature: ["0x1"] }, deps(false)), (e) => e.status === 403);
  assert.equal(seen[0].addr, V2.platformRecipient, "checked against STARKPad's owner account, nothing else");
  assert.equal(seen[0].typed.primaryType, "VetMark");
  assert.deepEqual(own(await S.vettedMap()), {}, "a refused signature writes nothing");
  await assert.rejects(S.setVetted({ token: T, vet: true, at: now, signature: ["0x1"] }, deps("unreachable")), (e) => e.status === 503);
  await assert.rejects(S.setVetted({ token: "0x0" + "cd".repeat(31), vet: true, at: now, signature: ["0x1"] }, deps(true)), /only STARKPad launches/);
  await assert.rejects(S.setVetted({ token: T, vet: true, at: now - 11 * 60_000, signature: ["0x1"] }, deps(true)), /clock/);

  const v = await S.setVetted({ token: T, vet: true, note: "  Real <b>docs</b>, team KYC'd ", at: now, signature: ["0x1"] }, deps(true));
  assert.equal(v.note, "Real b docs /b , team KYC'd".replace(/\s+/g, " "));
  assert.equal(seen.at(-1).typed.message.digest, V.vetTypedData(v.token, true, v.note, now).message.digest, "the note is what was signed");
  assert.notEqual(V.vetTypedData(v.token, true, "other", now).message.digest, seen.at(-1).typed.message.digest);
  assert.deepEqual(Object.values(own(await S.vettedMap(now + 25 * 3_600_000))).map((x) => x.note), [v.note]);
  // replay of the same (or an older) signature after a removal is refused
  now += 1000;
  await S.setVetted({ token: T, vet: false, at: now, signature: ["0x1"] }, deps(true));
  assert.deepEqual(own(await S.vettedMap()), {});
  await assert.rejects(S.setVetted({ token: T, vet: true, note: v.note, at: now - 1000, signature: ["0x1"] }, deps(true)), /older/);
  assert.deepEqual(own(await S.vettedMap()), {});
  // the stored blob itself
  const blob = await KV.kvRead(S.VET_KEY, {});
  assert.equal(Object.values(blob.v)[0].vetted, false);
});

test("the default write path is the real KYC-grade check (verifyStarknetTyped, V2.platformRecipient), no weaker one", () => {
  const s = src("lib/server/starknet/vetting.ts");
  assert.match(s, /const realDeps: VetDeps = \{ launch: getLaunch, verify: verifyStarknetTyped, now: Date\.now \}/);
  assert.match(s, /deps\.verify\(V2\.platformRecipient, vetTypedData\(/);
  assert.match(s, /if \(ok !== true\) throw bad\("only STARKPad's owner can vet tokens", 403\)/);
  const r = src("app/api/starknet/launches/route.ts");
  assert.match(r, /if \(typeof body\?\.vet === "boolean"\) \{ const v = await setVetted\(body\);/, "POST passes the body; no deps override from a request");
});

test("checklist: look-alike tickers (protected and other launches), official exempt", () => {
  const others = [{ token: "0x1", symbol: "MOON" }, { token: "0x2", symbol: "BRRR" }];
  assert.equal(S.lookalikeOf({ token: "0x3", symbol: "M00N" }, others), "MOON");
  assert.equal(S.lookalikeOf({ token: "0x3", symbol: "5TRK" }, others), "STRK");
  assert.equal(S.lookalikeOf({ token: "0x1", symbol: "MOON" }, others), "", "itself is not a look-alike");
  assert.equal(S.lookalikeOf({ token: "0x3", symbol: "ZAP" }, others), "");
  assert.equal(S.lookalikeOf({ token: "0x3", symbol: "STARKPAD", official: true }, others), "");
});

test("section split: one board request carries `vetted`; the board renders Utility above Memes with the badges", () => {
  const r = src("app/api/starknet/launches/route.ts");
  assert.match(r, /Promise\.allSettled\(\[launchIndex\(\), listLaunches\([A-Z_0-9]+\), externalTokens\(\), vettedMap\(\)\]/, "read alongside the board, not a second request");
  assert.match(r, /featured: FEATURED_TOKENS(\.filter\(\(t\) => !hidden\.has\(stageKey\(t\)\)\))?,\n\s*vetted(: vettedShown)?/);
  // ?vetting=1 never goes through the route cache (audit 2026-12-07 #3/#5): owner fresh, public one shared copy
  assert.doesNotMatch(r, /const LAUNCHES_PARAMS = \[[^\]]*"vetting"/);
  assert.match(r, /if \(new URL\(req\.url\)\.searchParams\.has\("vetting"\)\) return vettingGET\(req\);/);
  assert.match(r, /snConditionAuthorized\(req, V2\.platformRecipient\)/);
  assert.match(r, /owner \? await vettingRows\(\{ owner: true \}\) : await swr\("starknet:vetting:public", 15_000, 120_000, \(\) => vettingRows\(\{ owner: false \}\)\)/);
  assert.match(r, /const LAUNCHES_PARAMS = \[[^\]]*"sparks"[^\]]*"full"/, "?sparks= and ?full=1 get their own cache keys");
  const b = src("components/starknet/LaunchBoard.tsx");
  assert.match(b, /splitSections\(rows, data\?\.vetted\)/);
  assert.match(b, /\{ k: "utility", title: "Utility", list: utility \}, \{ k: "memes", title: "Memes", list: memes \}/, "Utility first");
  assert.match(b, /<VetBadges vetted=\{!!teamVet\}/, "team-vetted: Vetted by STARKPad team + SAFU (VetBadges)");
  assert.match(b, />Unvetted<\/span>/);
  assert.doesNotMatch(b, /useBoard\([^)]*\)[\s\S]*fetch\(withBase\(`\/api\/starknet\/launches\?vetting/, "the board never asks for the checklist");
  const p = src("app/(site)/starknet/page.tsx");
  // the Launch tab's preview is the market grid now: its featured cards pick from the whole list, vetted first
  assert.match(p, /<MarketGrid data=\{board\.data \?\? null\} preview=\{10\}/, "the preview reads the whole list (a vetted token past the newest still leads)");
  assert.match(src("components/starknet/MarketGrid.tsx"), /pickFeatured\(enriched, \{ flagged, starkpad: enrich\(starkpadStub\(\)\) \}\)/);
});

test("table board (Discover): Utility rows out of the shown rows, vetted first by activity, the rest untouched; TerminalBoard wires it", () => {
  const r = (i, source, volUsd = null, txns = null) => ({ token: "0x" + (0x200 + i).toString(16), symbol: `R${i}`, source, volUsd, txns, holders: null });
  const view = [r(1, "launchy", 999), r(2, "starkpad", 5), r(3, "starkpad", 50), r(4, "starkpad", 1), r(5, "starkpad", 9_999), r(6, "qubyt")];
  const launches = [{ token: view[1].token, kind: "meme" }, { token: view[2].token, kind: "utility" }, { token: view[3].token, taxBps: 600 }, { token: view[4].token, kind: "utility" }];
  const vetted = { [view[1].token]: { note: "" }, [view[3].token]: { note: "" } }; // R2 (a meme: vetting puts it in Utility), R4
  const ranked = V.splitTableRows(view, launches, vetted, true);
  assert.deepEqual(ranked.utility.map((x) => [x.symbol, x.vet]), [["R2", "vetted"], ["R4", "vetted"], ["R3", "unvetted"], ["R5", "unvetted"]]);
  assert.deepEqual(ranked.rest.map((x) => x.symbol), ["R1", "R6"], "other launchpads and memes keep their order");
  // a chosen sort / search: vetted still first, each group in the shown order
  assert.deepEqual(V.splitTableRows([...view].reverse(), launches, vetted, false).utility.map((x) => x.symbol), ["R4", "R2", "R5", "R3"]);
  const t = src("components/starknet/TerminalBoard.tsx");
  assert.match(t, /splitTableRows\(view, data\.launches, data\.vetted, !sort && !q\.trim\(\)\)/, "same shown rows: search, filters, tab, sort");
  assert.match(t, /trendingSplit\(rest,/, "trending pins and ranks the rest as before");
  assert.match(t, /data-board-section="utility"[\s\S]*data-board-section="memes"[\s\S]*<Table rows=\{trend \? trend\.organic : rest\}/, "Utility above Memes");
  assert.equal((t.match(/<LookalikePill r=\{r\} \/><EcosystemPill token=\{r\.token\} \/><VetPill r=\{r\} \/>/g) ?? []).length, 2, "desktop and phone rows keep the look-alike pill and add the vet pill");
});

test("holder preview: a fresh vet is hidden from the public map for STARKPAD_HOLDER_PREVIEW_HOURS; the owner sees it; a note edit keeps the window", async () => {
  const T = "0x0" + "ef".repeat(31);
  const full = "0x" + BigInt(T).toString(16).padStart(64, "0");
  let now = 1_900_000_000_000;
  const deps = { launch: async (t) => (BigInt(t) === BigInt(T) ? { token: full, symbol: "EARLY", version: 2 } : null), now: () => now, verify: async () => true };
  const v = await S.setVetted({ token: T, vet: true, note: "first", at: now, signature: ["0x1"] }, deps);
  assert.equal(v.since, now);
  const H = 3_600_000;
  assert.equal((await S.vettedMap(now + 23 * H, 24))?.[full], undefined, "inside the window: public board doesn't show it");
  assert.deepEqual((await S.vettedMap(now + 24 * H, 24))?.[full], { note: "first" }, "public once the window passes");
  assert.deepEqual((await S.vettedMap(now + H, 0))?.[full], { note: "first" }, "STARKPAD_HOLDER_PREVIEW_HOURS=0: no window");
  // a note edit 30 h later doesn't send it back into the holders-only window
  now += 30 * H;
  const e = await S.setVetted({ token: T, vet: true, note: "edited", at: now, signature: ["0x1"] }, deps);
  assert.equal(e.since, now - 30 * H);
  assert.deepEqual((await S.vettedMap(now, 24))?.[full], { note: "edited" });
  // remove then re-vet: a new window
  now += 1000; await S.setVetted({ token: T, vet: false, at: now, signature: ["0x1"] }, deps);
  now += 1000; await S.setVetted({ token: T, vet: true, note: "again", at: now, signature: ["0x1"] }, deps);
  assert.equal((await S.vettedMap(now + H, 24))?.[full], undefined);
  // the owner panel reads the blob itself (every mark, window or not); the holder route lists the window's marks
  const sv = src("lib/server/starknet/vetting.ts");
  assert.match(sv, /export async function vettingRows[\s\S]*kvRead<VetBlob>\(VET_KEY, \{\}\)[\s\S]*vet: publicVet\(blob\[l\.token\], owner, now, hours\)/);
  assert.match(sv, /websiteReachable: owner \? await siteReachable\(site\) : null/, "no creator site fetched for a public call");
  // the public view of the panel's rows: a mark inside the window reads as none; the owner sees it as stored
  const stored = { vetted: true, note: "again", at: now, since: now };
  assert.equal(S.publicVet(stored, false, now + H, 24), null);
  assert.deepEqual(S.publicVet(stored, true, now + H, 24), stored);
  assert.deepEqual(S.publicVet(stored, false, now + 24 * H, 24), { vetted: true, note: "again", at: now });
  assert.deepEqual(S.publicVet({ vetted: false, note: "", at: now }, false, now + H, 24), { vetted: false, note: "", at: now });
  assert.equal(S.publicVet(undefined, false, now, 24), null);
  assert.doesNotMatch(sv.slice(sv.indexOf("export async function vettingRows")), /vettedMap\(/);
  assert.match(sv, /vetVisible\(vetSince\(e\), false, now, hours\)/);
  const hr = src("app/api/starknet/holder/route.ts");
  assert.match(hr, /snConditionAuthorized\(req, address\)[\s\S]*if \(!status\.holder\) return NextResponse\.json\(\{ error: "holders only" \}, \{ status: 403 \}\)[\s\S]*!vetVisible\(e\.since \?\? e\.at, false, now, hours\)/);
});

test("STARKStock (OWNER_VETTED only) carries the Vetted badge for everyone at once; STARKPerps never does", async () => {
  const STOCK = "0x075d2df3538c96034ad4c9b15d6912da1f271fce4ba8c16292a7f642a809ba2a";
  const PERPS = "0x05024cc1a8db991e8f2d232bf941261dc07d5b1f85279ea99c1bd3891a63cedd";
  assert.deepEqual([...S.OWNER_VETTED], [STOCK], "one explicit address");
  const now = Date.now();
  for (const hours of [0, 24, 720]) {
    const m = await S.vettedMap(now, hours);
    assert.deepEqual(m[STOCK], { note: "STARKs Ecosystem project" }, `public with a ${hours} h holders window`);
    assert.equal(V.vetLookup(m)(PERPS), null, "STARKPerps is not vetted");
  }
  assert.deepEqual(V.vetLookup(await S.vettedMap())(STOCK.replace("0x0", "0x")), { note: "STARKs Ecosystem project" }, "any felt spelling");
  // the board's sections: in the vetted section, sorted by activity (no time read)
  const rows = [{ token: STOCK, activity: { vol24Usd: 1, trades24h: 1, holders: null } }, { token: PERPS, activity: { vol24Usd: 9, trades24h: 9, holders: null } }];
  const sec = V.splitSections(rows, await S.vettedMap());
  assert.deepEqual(sec.vetted.map((r) => r.token), [STOCK]);
  const sv = src("lib/server/starknet/vetting.ts");
  assert.match(sv, /for \(const t of OWNER_VETTED\) if \(!marked\.has\(vetKey\(t\)\) && /, "an owner mark (even vetted:false) wins");
  assert.doesNotMatch(sv, /ECOSYSTEM_TOKENS/);
});
