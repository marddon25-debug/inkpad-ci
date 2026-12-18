// STARKPad home, beside the featured $STARKPAD card (owner 2026-12-08): "Qubyt launches" + "Launchpad" blocks, the
// richer TEK cards (links, status, one-line description) and the developers' Apply form with its owner review queue.
// Real data only, "-" for unknown, no platform totals; applications never publish; applicant text is untrusted.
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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sn-side-"));
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "", STARKNET_RPC_URL: "" });
delete process.env.VERCEL;
process.chdir(TMP);
globalThis.fetch = async () => new Response("offline", { status: 503 });

const F = await import("../lib/starknet/featuredSide.ts");
const A = await import("../lib/starknet/tekApply.ts");
const K = await import("../lib/starknet/tek.ts");
const G = await import("../lib/starknet/marketGrid.ts");
const S = await import("../lib/server/starknet/tekApply.ts");
const { V2 } = await import("../lib/starknet/v2.ts");

const NOW = 1_800_000_000_000;
const nowSec = NOW / 1000;
const row = (o) => ({ token: "0x1", symbol: "T", name: "Tok", source: "qubyt", quoteSymbol: "STRK", priceUsd: null, ch5m: null, ch1h: null, ch6h: null, ch24h: null, volUsd: null, liqUsd: null, mcapUsd: null, txns: null, holders: null, createdAt: 0, lastTradeAt: null, ...o });

test("Qubyt block: only Qubyt rows, most active first or newest first, nothing invented", () => {
  const rows = [
    row({ token: "0xa", symbol: "QA", volUsd: 50, txns: 3, lastTradeAt: nowSec - 60, priceUsd: 0.0123, ch24h: 4.2, createdAt: NOW - 5e6 }),
    row({ token: "0xb", symbol: "QB", volUsd: 9000, txns: 80, lastTradeAt: nowSec - 30, createdAt: NOW - 9e6 }),
    row({ token: "0xc", symbol: "QC", createdAt: NOW - 1e6 }), // launched, never traded
    row({ token: "0xd", symbol: "LY", source: "launchy", volUsd: 1e6, txns: 999, lastTradeAt: nowSec, createdAt: NOW }),
    row({ token: "0xe", symbol: "SP", source: "starkpad", volUsd: 1e6, txns: 999, lastTradeAt: nowSec, createdAt: NOW }),
    row({ token: "0xf", symbol: "FT", source: "featured", volUsd: 1e6, createdAt: NOW }),
    row({ token: "0x0a", symbol: "DUP", volUsd: 1e9, createdAt: NOW }), // the same felt as 0xa, spelled differently
  ];
  const active = F.qubytPicks(rows, "active", 5, NOW);
  assert.deepEqual(active.map((r) => r.symbol), ["QB", "QA"], "by activity; an untraded token is not 'active'; other pads never listed");
  assert.equal(active[1].priceUsd, 0.0123); assert.equal(active[1].ch24h, 4.2);
  assert.equal(active[0].priceUsd, null, "unknown price stays unknown"); assert.equal(active[0].ch24h, null);
  assert.deepEqual(F.qubytPicks(rows, "new", 5, NOW).map((r) => r.symbol), ["QC", "QA", "QB"]);
  assert.deepEqual(F.qubytPicks(rows, "new", 1, NOW).map((r) => r.symbol), ["QC"]);
  assert.deepEqual(F.qubytPicks(rows, "active", 5, NOW, (r) => r.symbol === "QB").map((r) => r.symbol), ["QA"], "flagged rows are skipped");
  assert.deepEqual(F.qubytPicks([], "active"), []); assert.deepEqual(F.qubytPicks(null, "new"), []);
  assert.deepEqual(F.qubytPicks([row({ source: "starkpad", volUsd: 5 })], "active"), [], "no Qubyt rows: an empty list, never a filler");
  assert.equal(F.qubytPicks([row({ priceUsd: NaN, ch24h: Infinity, volUsd: 1 })], "active", 5, NOW)[0].priceUsd, null);
});

test("Launchpad block: STARKPad's own launches only: newest, closest to graduating, graduated", () => {
  const rows = [
    row({ token: "0x10", symbol: "POOL", source: "starkpad", createdAt: NOW - 3e6, mcapUsd: 4200, ch24h: null }),
    row({ token: "0x11", symbol: "BADLOCK", source: "starkpad", createdAt: NOW, lpLock: "not-effective" }),
    row({ token: "0x12", symbol: "NOTIME", source: "starkpad", createdAt: 0 }),
    row({ token: "0x13", symbol: "QQ", source: "qubyt", createdAt: NOW }),
    row({ token: "0x20", symbol: "C1", source: "starkpad", createdAt: NOW - 2e6, logo: "https://x.example/l.png" }),
  ];
  const sec = (ms) => Math.floor(ms / 1000);
  const curve = [
    { token: "0x20", symbol: "C1", name: "Curve one", createdAt: sec(NOW - 2e6), progress: 0.4, mcapUsd: 900, migrated: false },
    { token: "0x21", symbol: "C2", name: "Curve two", createdAt: sec(NOW - 1e6), progress: 0.93, mcapUsd: 5000, migrated: false },
    { token: "0x22", symbol: "G1", name: "Grad one", createdAt: sec(NOW - 8e6), progress: 1, mcapUsd: 70000, migrated: true },
    { token: "0x23", symbol: "G2", name: "Grad two", createdAt: sec(NOW - 4e6), progress: 1, mcapUsd: 30000, migrated: true },
    { token: "0x24", symbol: "FULL", name: "Complete", createdAt: sec(NOW - 5e6), progress: 1, mcapUsd: 1, migrated: false },
    { token: "0x11", symbol: "BADLOCK", name: "x", createdAt: sec(NOW), progress: 0.99, mcapUsd: 1, migrated: false },
    { token: "0x25", symbol: "NAN", name: "x", createdAt: sec(NOW - 6e6), progress: NaN, mcapUsd: 5, migrated: false },
  ];
  const o = { curveStrkUsd: 0.1 };
  assert.deepEqual(F.launchpadPicks(rows, curve, "new", { ...o, n: 9 }).map((r) => r.symbol), ["C2", "C1", "POOL", "G2", "FULL", "NAN", "G1"], "newest first; no time, a bad lock or another pad: left out; a curve launch once");
  assert.deepEqual(F.launchpadPicks(rows, curve, "new", o).length, 5);
  const grad = F.launchpadPicks(rows, curve, "graduating", o);
  assert.deepEqual(grad.map((r) => [r.symbol, r.curvePct]), [["C2", 93], ["C1", 40]], "closest to graduation first; complete or unknown progress is not 'graduating'");
  assert.equal(grad[1].logo, "https://x.example/l.png", "the board's logo when it has the token");
  const done = F.launchpadPicks(rows, curve, "graduated", o);
  assert.deepEqual(done.map((r) => r.symbol), ["G2", "G1"]); assert.equal(done[0].curvePct, null); assert.equal(done[0].mcapUsd, 30000);
  assert.equal(F.launchpadPicks(rows, curve, "graduated", { curveStrkUsd: 0 })[0].mcapUsd, null, "no STRK price: no curve market cap");
  assert.deepEqual(F.launchpadPicks(rows, null, "graduating"), []); assert.deepEqual(F.launchpadPicks(null, null, "new"), []);
  assert.deepEqual(F.launchpadPicks(rows, null, "new").map((r) => r.symbol), ["C1", "POOL"]);
  assert.deepEqual(F.padFigure(grad[0]), { kind: "curve", pct: 93 }); assert.deepEqual(F.padFigure({ ...done[0], mcapUsd: null }), { kind: "mcap", usd: null });
});

test("one launches list: both pads together, the pad on every row, $STARKPAD left to its own card", () => {
  const rows = [
    row({ token: "0xa", symbol: "QA", volUsd: 50, txns: 3, lastTradeAt: nowSec - 60, createdAt: NOW - 5e6, mcapUsd: 700 }),
    row({ token: "0xb", symbol: "QB", volUsd: 9000, txns: 80, lastTradeAt: nowSec - 30, createdAt: NOW - 9e6 }),
    row({ token: "0xc", symbol: "QC", createdAt: NOW - 1e6 }), // launched, never traded
    row({ token: "0x10", symbol: "POOL", source: "starkpad", volUsd: 400, txns: 9, lastTradeAt: nowSec - 45, createdAt: NOW - 3e6, mcapUsd: 4200 }),
    row({ token: "0x11", symbol: "BADLOCK", source: "starkpad", volUsd: 1e6, txns: 999, lastTradeAt: nowSec, createdAt: NOW, lpLock: "not-effective" }),
    row({ token: "0x12", symbol: "SP", source: "starkpad", volUsd: 5e6, txns: 5000, lastTradeAt: nowSec, createdAt: NOW - 7e6 }), // stands in for $STARKPAD
    row({ token: "0xd", symbol: "LY", source: "launchy", volUsd: 1e6, txns: 999, lastTradeAt: nowSec, createdAt: NOW }),
    row({ token: "0x0a", symbol: "DUP", volUsd: 1, txns: 1, createdAt: NOW - 6e6 }), // the same felt as 0xa
  ];
  const curve = [{ token: "0x21", symbol: "C2", name: "Curve two", createdAt: Math.floor((NOW - 2e6) / 1000), progress: 0.93, mcapUsd: 5000, migrated: false }, { token: "0x22", symbol: "G1", name: "Grad", createdAt: Math.floor((NOW - 8e6) / 1000), progress: 1, mcapUsd: 70000, migrated: true }];
  const o = { nowMs: NOW, curveStrkUsd: 0.1, exclude: (t) => t === "0x12" };
  const active = F.launchPicks(rows, curve, "active", o);
  assert.deepEqual(active.map((r) => [r.symbol, r.source]), [["QB", "qubyt"], ["POOL", "starkpad"], ["QA", "qubyt"]], "one list by activity; no untraded token, bad lock, other pad, duplicate or excluded token");
  assert.equal(active[1].mcapUsd, 4200); assert.equal(active[0].mcapUsd, null, "unknown stays unknown");
  assert.deepEqual(F.launchPicks(rows, curve, "new", o).map((r) => [r.symbol, r.source]), [["QC", "qubyt"], ["C2", "starkpad"], ["POOL", "starkpad"], ["QA", "qubyt"], ["G1", "starkpad"], ["QB", "qubyt"]], "newest first across both pads");
  assert.equal(F.launchPicks(rows, curve, "new", { ...o, n: 2 }).length, 2);
  assert.equal(F.launchPicks(rows, curve, "new", o).length, F.LAUNCH_ROWS);
  assert.deepEqual(F.launchPicks(rows, curve, "graduating", o).map((r) => [r.symbol, r.source, r.curvePct]), [["C2", "starkpad", 93]]);
  assert.deepEqual(F.launchPicks(rows, curve, "graduated", o).map((r) => r.symbol), ["G1"]);
  assert.deepEqual(F.launchPicks(rows, curve, "active", { ...o, skip: (r) => r.symbol === "QB" }).map((r) => r.symbol), ["POOL", "QA"], "flagged Qubyt rows are skipped");
  assert.deepEqual(F.launchPicks(rows, curve, "active", { nowMs: NOW }).map((r) => r.symbol)[0], "SP", "without the exclusion the busiest leads");
  assert.deepEqual(F.launchPicks(null, null, "active"), []); assert.deepEqual(F.launchPicks([], [], "new"), []);
  assert.deepEqual(F.LAUNCH_MODES.map((m) => m.k), ["trending", "new", "active", "graduating", "graduated"], "trending tokens lead (owner 2026-12-09)");
  assert.equal(F.LAUNCH_DEFAULT, "trending");
});

test("Featured stays $STARKPAD only; the blocks sit beside it, load after the grid, add no request and no totals", () => {
  assert.equal(G.FEATURED_MAX, 1);
  assert.deepEqual(G.pickFeatured([]).map((i) => i.symbol), ["STARKPAD"]);
  const ui = src("components/starknet/MarketGrid.tsx");
  assert.match(ui, /const FeaturedSide = dynamic\(\(\) => import\("\.\/FeaturedSide"\)\.then\(\(m\) => m\.FeaturedSide\), \{ ssr: false/);
  // owner 2026-12-12: the promoted tokens' cards (lib/starknet/featuredTokens.ts) sit in the same row, tagged "Featured"
  assert.match(ui, /data-featured-count=\{featured\.length \+ \(FEATURED_CARD \? extras\.length : 0\)\}>\{featuredShown\.map\([^\n]*\n(?:[^\n]*\n){1,6}?\s*<FeaturedSide rows=\{rows\} curve=\{curve\}/, "in the featured row, after the card");
  const side = src("components/starknet/FeaturedSide.tsx");
  assert.doesNotMatch(side, /fetch\(|usePoll|useEffect/, "reads the board the page already polls");
  // owner 2026-12-08: one "Launches" block (not two); every row names its pad, so a Qubyt token is never read as a STARKPad launch
  assert.equal((side.match(/<section /g) ?? []).length, 1, "one block");
  assert.match(side, /data-featured-side="launches"/); assert.match(side, /"Trending" : "Launches"\}<\/h4>/);
  assert.match(side, /useState<LaunchMode>\(LAUNCH_DEFAULT\)/, "opens newest-first"); assert.match(side, /"Most traded tokens right now" : "From STARKPad and Qubyt"/);
  assert.match(side, /const SOURCE_LABEL: Record<LaunchRow\["source"\], string> = \{ starkpad: "STARKPad", qubyt: "Qubyt", other: "" \};/);
  assert.match(side, /data-side-source=\{r\.source\}>\{tag\}<\/span>/, "the pad on every row");
  assert.match(side, /launched on \$\{tag\}` : /, "and in the row's accessible name");
  assert.match(side, /launchPicks\(rows, curve, mode, \{ n: LAUNCH_ROWS \+ LG_EXTRA_ROWS, curveStrkUsd, skip: skipFlagged, exclude: isStarkpadToken \}\)/, "$STARKPAD is the card beside it: not repeated");
  // owner 2026-12-12: pinned tokens (and rows under a pinned ticker) are not repeated in the ranked rows; $STARKPAD's pin reads "Official"
  assert.match(side, /!pinKeys\.has\(canon\(r\.token\)\) && !pinSyms\.has/, "pinned tokens are not repeated in the ranked rows");
  assert.match(side, /isOfficialPin\(p\.token\)[\s\S]{0,200}OFFICIAL_TAG/, "$STARKPAD's pinned row reads Official");
  assert.match(side, /data-side-empty>\{LAUNCH_MODES\.find\(\(m\) => m\.k === mode\)!\.empty\}/);
  assert.match(side, /href=\{href\(r\.token\)\}/); assert.match(side, /`\/terminal\/\$\{token\}\?chain=starknet`/);
  assert.match(side, /min-h-\[48px\]/, "rows are at least 44 px tap targets");
  assert.match(side, /f\.usd === null \? "-"/);
  assert.doesNotMatch(side, /stats\b|liquidityUsd|\.count\b|\.length\}\s*(launches|tokens)/, "no platform-wide totals");
  for (const f of ["components/starknet/FeaturedSide.tsx", "components/starknet/TekApply.tsx", "components/owner/OwnerTekApplications.tsx", "lib/starknet/featuredSide.ts", "lib/starknet/tekApply.ts"]) {
    assert.doesNotMatch(src(f), /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, `${f}: no emojis`);
    assert.doesNotMatch(src(f), /launchy/i, f);
  }
});

const GOOD = { name: "Nova Vaults", description: "Yield vaults on Starknet", website: "https://nova.example", x: "@nova_fi", telegram: "", docs: "docs.nova.example/start", contract: "0xABC123", launch: "January, STRK pair", contact: "@nova_dev on Telegram", vetting: "Contract audit status and the liquidity lock" };

test("application form: strict fields, length limits, http(s) links only, plain text", () => {
  const a = A.cleanApplication({ ...GOOD, extra: "dropped", id: "x", at: 1 });
  assert.deepEqual(a, { name: "Nova Vaults", description: "Yield vaults on Starknet", website: "https://nova.example/", x: "https://x.com/nova_fi", telegram: "", docs: "https://docs.nova.example/start", contract: "0xabc123", launch: "January, STRK pair", contact: "@nova_dev on Telegram", vetting: "Contract audit status and the liquidity lock" });
  const bad = (o, re) => assert.throws(() => A.cleanApplication({ ...GOOD, ...o }), (e) => e.status === 400 && re.test(e.message), JSON.stringify(o));
  bad({ name: "" }, /Project name/); bad({ name: "x".repeat(500) }, /Project name/); bad({ name: 5 }, /text only/); bad({ name: ["a"] }, /text only/);
  bad({ website: "javascript:alert(1)" }, /Website/); bad({ website: "data:text/html,<b>" }, /Website/); bad({ docs: "ftp://files.example/a" }, /Docs/);
  bad({ website: "https://user:pw@evil.example" }, /Website/); bad({ website: "https://localhost/x" }, /Website/); bad({ website: "https://nova.example/\"><img>" }, /Website/);
  bad({ website: "https://" + "a".repeat(300) + ".example" }, /Website/);
  bad({ website: "", x: "", docs: "", telegram: "" }, /at least one/);
  bad({ contract: "0xZZ" }, /Contract/); bad({ contract: "abc" }, /Contract/); bad({ contract: "0x" + "1".repeat(65) }, /Contract/);
  bad({ contract: "", launch: "" }, /contract address or your planned launch/);
  bad({ contact: "" }, /contact/i); bad({ vetting: "short" }, /vetted/); bad({ vetting: "y".repeat(5000) }, /What to vet/);
  for (const v of [null, undefined, "str", 7, []]) assert.throws(() => A.cleanApplication(v), /expected a form/);
  assert.equal(A.cleanApplication({ ...GOOD, contract: "" }).contract, "", "a planned launch needs no contract");
  assert.equal(A.cleanApplication({ ...GOOD, website: "http://nova.example" }).website, "http://nova.example/", "http is allowed");
  // markup and control characters never survive
  const x = A.cleanApplication({ ...GOOD, name: "<script>alert(1)</script>Nova\u0000\u202e", description: "a\nb\t<img src=x onerror=1>", vetting: "please <b>vet</b> everything\r\nthanks" });
  for (const v of Object.values(x)) assert.doesNotMatch(v, /[<>\u0000-\u001f\u202e]/);
  assert.equal(x.name, "script alert(1) /script Nova");
  assert.ok(A.cleanApplication({ ...GOOD, description: "d".repeat(200) }).description.length <= A.APPLY_LIMITS.description);
  assert.ok(A.APPLY_BODY_MAX <= 8192);
});

test("project links: only recorded, only http(s), never invented", () => {
  assert.deepEqual(A.projectLinks({ website: "https://a.example", x: "", telegram: "https://t.me/abcd", docs: undefined }).map((l) => [l.k, l.label, l.href]), [["website", "Website", "https://a.example/"], ["telegram", "Telegram", "https://t.me/abcd"]]);
  assert.deepEqual(A.projectLinks({ website: "javascript:alert(1)", x: "data:text/html,x", telegram: " ", docs: "//evil.example" }), []);
  assert.deepEqual(A.projectLinks({}), []); assert.deepEqual(A.projectLinks(null), []);
  assert.equal(A.safeHttpUrl("HTTPS://Good.Example/p?q=1"), "https://good.example/p?q=1");
  for (const u of ["vbscript:x", "https://a b.example", "https://ex ample.com", "https://a.example/<x>", "https://127.0.0.1/", "https://[::1]/", "blob:https://a.example/1", 7, null]) assert.equal(A.safeHttpUrl(u), "", String(u));
  assert.equal(A.UNTRUSTED_REL, "noopener noreferrer nofollow");
});

test("applications are a private queue: stored capped, listed newest first, dismissed by id, never in the TEK answer", async () => {
  let t = 1000;
  const a = await S.submitApplication(GOOD, () => t++);
  const b = await S.submitApplication({ ...GOOD, name: "Second One" }, () => t++);
  assert.match(a.id, /^[0-9a-f]{18}$/); assert.notEqual(a.id, b.id);
  const list = await S.listApplications();
  assert.deepEqual(list.map((x) => x.name), ["Second One", "Nova Vaults"]);
  assert.equal(list[1].website, "https://nova.example/", "stored canonical, not as typed");
  await assert.rejects(S.submitApplication({ ...GOOD, website: "javascript:alert(1)" }), (e) => e.status === 400);
  assert.equal((await S.listApplications()).length, 2, "a refused form stores nothing");
  // the TEK lists (teaser and full) never read the queue: applying publishes nothing
  const T = await import("../lib/server/starknet/tek.ts");
  const full = await T.tekFull(async () => null);
  assert.ok(!/Nova Vaults|Second One|nova\.example/.test(JSON.stringify(full)));
  assert.doesNotMatch(src("lib/server/starknet/tek.ts"), /tekApply|APPLY_KEY/);
  assert.doesNotMatch(src("app/api/starknet/tek/route.ts"), /tekApply|APPLY_KEY/);
  assert.doesNotMatch(src("app/api/starknet/launches/route.ts"), /tekApply|tek-apply/);
  assert.equal(await S.dismissApplication(a.id), true); assert.equal(await S.dismissApplication(a.id), false);
  await assert.rejects(S.dismissApplication("../../x"), /not an application id/); await assert.rejects(S.dismissApplication(undefined), /not an application id/);
  assert.deepEqual((await S.listApplications()).map((x) => x.name), ["Second One"]);
  // the cap: past it the queue refuses (429) instead of growing
  for (let i = 1; i < A.APPLY_QUEUE_MAX; i++) await S.submitApplication({ ...GOOD, name: `Fill ${i}` }, () => t++);
  await assert.rejects(S.submitApplication(GOOD, () => t++), (e) => e.status === 429);
  assert.equal((await S.listApplications()).length, A.APPLY_QUEUE_MAX);
  assert.equal(S.isTekOwner(V2.platformRecipient), true); assert.equal(S.isTekOwner("0x123"), false); assert.equal(S.isTekOwner(""), false);
});

test("the route: capped body, per-IP rate limits, owner-only reads and removals with the wallet's own signature", () => {
  const r = src("app/api/starknet/tek/apply/route.ts");
  assert.match(r, /readJsonCapped\(req, APPLY_BODY_MAX\)/);
  assert.match(r, /rateLimit\(`sn:tek:apply:m:\$\{ip\}`, 6, 60_000\)/); assert.match(r, /rateLimit\(`sn:tek:apply:h:\$\{ip\}`, 3, 3_600_000\)/); assert.match(r, /rateLimit\("sn:tek:apply:all", 40, 3_600_000\)/);
  assert.match(r, /cleanApplication\(body\?\.application\);\s*if \(!rateLimit\(`sn:tek:apply:h:/, "validated before storing");
  assert.match(r, /"cache-control": "no-store, private"/); assert.doesNotMatch(r, /s-maxage|public,/);
  // GET and DELETE both go through owner(): the owner's address first, then its signature
  assert.match(r, /if \(!isTekOwner\(address\)\) return NextResponse\.json\(\{ error: "owner only" \}, \{ status: 403/);
  assert.match(r, /if \(!\(await snConditionAuthorized\(req, address\)\)\) return NextResponse\.json\([^\n]*status: 401/);
  for (const m of ["GET", "DELETE"]) assert.match(r, new RegExp(`export async function ${m}\\(req: Request\\) \\{[\\s\\S]*?const no = await owner\\(req\\);\\s*if \\(no\\) return no;`), m);
  assert.doesNotMatch(r, /setSoon|SOON_KEY|VET_KEY/, "the route cannot publish");
});

test("TEK cards: status, one-line description, links as plain text with safe rel; Apply is open to everyone; the list stays gated", () => {
  const ui = src("components/starknet/TekVettedSection.tsx");
  assert.match(ui, /const full = tekUnlocked\(mine\) \? mine!\.full! : null;/, "the project list is still the signed holder answer only");
  assert.match(ui, /<TekApplyButton \/><\/span>\s*<\/span>\s*<h3 [^\n]*<\/h3>\s*<\/header>/, "Apply sits in the header, outside the gate");
  assert.match(ui, /target="_blank" rel=\{UNTRUSTED_REL\}/); assert.match(ui, /const links = projectLinks\(p\);\s*if \(!links\.length\) return null;/);
  assert.match(ui, /data-live>Live<\/span>/); assert.match(ui, /data-upcoming>Upcoming<\/span>/); assert.match(ui, /<StatusChip live=\{!!s\.token\} \/>/);
  assert.match(ui, /data-tek-desc>\{dash\(v\.description\)\}/); assert.match(ui, /data-tek-desc>\{dash\(s\.description\)\}/);
  assert.match(ui, /\[@media\(pointer:coarse\)\]:min-h-\[44px\]/);
  for (const f of ["components/starknet/TekVettedSection.tsx", "components/starknet/TekApply.tsx", "components/owner/OwnerTekApplications.tsx", "components/starknet/FeaturedSide.tsx"]) assert.doesNotMatch(src(f), /dangerouslySetInnerHTML|innerHTML/, f);
  const form = src("components/starknet/TekApply.tsx");
  assert.match(form, /postJson\("\/api\/starknet\/tek\/apply", \{ application \}\)/); assert.match(form, /application = cleanApplication\(f\)/);
  assert.match(form, /Nothing is published until the team approves it\./); assert.match(form, /role="dialog" aria-modal="true"/);
  for (const k of ["name", "website", "x", "telegram", "docs", "contract", "launch", "contact", "vetting"]) assert.match(form, new RegExp(`field\\("${k}"`), k);
  const own = src("components/owner/OwnerTekApplications.tsx");
  assert.match(own, /rel=\{UNTRUSTED_REL\}/); assert.match(own, /"x-sn-cond-auth": header/);
  const soon = src("components/owner/OwnerStarknetSoon.tsx");
  assert.match(soon, /\{isOwner && <OwnerTekApplications onUse=\{\(a\) => setForm\(\{ \.\.\.EMPTY,/, "approving = filling the Soon form; the signed Add to Soon publishes");
  assert.doesNotMatch(soon.slice(soon.indexOf("<OwnerTekApplications")), /vetted: true/, "an application never arrives pre-vetted");
});

test("Soon entries may record a docs link: https only, signed when set, old digests unchanged", () => {
  const base = { id: "nova", name: "Nova", description: "d", website: "https://nova.example", x: "", telegram: "", expected: "2027-01", token: "" };
  const plain = K.cleanSoon(base);
  assert.ok(!("docs" in plain), "absent stays absent");
  const withDocs = K.cleanSoon({ ...base, docs: "docs.nova.example" });
  assert.equal(withDocs.docs, "https://docs.nova.example/");
  assert.throws(() => K.cleanSoon({ ...base, docs: "javascript:alert(1)" }), /docs/);
  assert.throws(() => K.cleanSoon({ ...base, docs: "http://docs.nova.example" }), /docs/);
  const d = (e) => K.soonTypedData("nova", e, 5).message.digest;
  assert.notEqual(d(plain), d(withDocs), "docs are covered by the owner's signature");
  assert.equal(d(plain), d(K.cleanSoon({ ...base, docs: "" })));
  assert.deepEqual(A.projectLinks(withDocs).map((l) => l.k), ["website", "docs"]);
});

test("STARKs Ecosystem: a blurred upcoming-listing banner in STARKPerps' place, for everyone, static and data-free", () => {
  const ui = src("components/starknet/TekVettedSection.tsx");
  const a = ui.indexOf("function UpcomingBanner()");
  assert.ok(a > 0);
  const fn = ui.slice(a, ui.indexOf("\n}\n", a)).replace(/\b(max-)?w-full\b|\brounded-full\b/g, "");
  assert.match(fn, /^function UpcomingBanner\(\) \{/, "no props: nothing can be passed in");
  assert.doesNotMatch(fn, /\bfull\b|\bteaser\b|\bmine\b|pub\.|usePoll|fetch\(|useState|useEffect|\{[a-z]+\.[a-z]+\}/, "reads no data, gated or public");
  assert.match(fn, /<span aria-hidden className="pointer-events-none absolute inset-0 select-none" data-tek-mystery-art>/, "placeholder art, hidden from assistive tech");
  const art = fn.slice(fn.indexOf("data-tek-mystery-art>") + "data-tek-mystery-art>".length, fn.indexOf('<span className="absolute inset-x-0 bottom-0'));
  assert.match(art, /blur-\[7px\]/, "the logo and name shapes are blurred");
  assert.doesNotMatch(art.replace(/<[^>]*>/g, "").trim(), /[A-Za-z0-9]/, "the blurred part holds no text at all");
  assert.match(fn, /data-tek-mystery-tag>[\s\S]{0,200}Upcoming\s*<\/span>/);
  assert.match(fn, /data-tek-mystery-copy>Next listing<\/span>/);
  // owner 2026-12-14: the bar names the ecosystem and invites a launch
  assert.match(fn, /data-tek-upcoming-explore>Explore the \$STARKPAD STARKs Ecosystem<\/span>/);
  assert.match(fn, /<Link href="\/starknet#launch" data-tek-upcoming-launch[\s\S]{0,260}>Launch yours<\/Link>/);
  assert.match(fn, /aspect-video/, "the old banner's frame, so the row keeps its height");
  assert.doesNotMatch(fn, /animate-|transition|@keyframes|<video|<img/, "nothing moves: the same under reduced motion");
  assert.doesNotMatch(fn, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
  // everyone sees it: above the locked gate and above the signed list; the small teaser row is gone
  assert.match(ui, /<UpcomingBanner \/>\s*<div className="mt-auto [^\n]*data-tek-locked>/);
  assert.match(ui, /\{full \? <><UpcomingBanner \/>/);
  assert.equal((ui.match(/<UpcomingBanner \/>/g) ?? []).length, 2);
  assert.doesNotMatch(ui, /MysteryTeaser|<PerpsShowcase \/>/, "no teaser row, and STARKPerps' banner is not rendered");
  assert.match(ui, /const full = tekUnlocked\(mine\) \? mine!\.full! : null;/, "the signed list stays gated");
});
