// "TEK & Soon" (owner 2026-12-07): Discover's second panel, vetted + upcoming projects, gated at 0.25% of $STARKPAD
// (STARKPAD_TEK_MIN_BPS). Tier math in BigInt; the full list never in an unauthorized answer; Soon writes owner-only.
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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sn-tek-"));
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "", STARKNET_RPC_URL: "" });
delete process.env.VERCEL;
delete process.env.STARKPAD_TEK_MIN_BPS;
process.chdir(TMP);
globalThis.fetch = async () => new Response("offline", { status: 503 });

const K = await import("../lib/starknet/tek.ts");
const H = await import("../lib/starknet/holder.ts");
const S = await import("../lib/server/starknet/tek.ts");
const { V2 } = await import("../lib/starknet/v2.ts");

const E18 = 10n ** 18n;
const SECRET = { vetted: [{ token: "0xabc", symbol: "SECRETSYM", name: "Secret Project", note: "private-alpha-note", since: 1, description: "hidden desc", website: "https://secret.example", x: "", telegram: "", logo: "" }],
  soon: [{ id: "next-big", name: "Unannounced Thing", description: "early info", website: "https://soon.example", x: "", telegram: "", expected: "2027-01", token: "", at: 2 }] };
const leaks = (body) => /SECRETSYM|Secret Project|private-alpha-note|hidden desc|secret\.example|Unannounced|early info|soon\.example|next-big|0xabc/.test(JSON.stringify(body));

test("tier math: 0.5% of 1B = 5,000,000 STARKPAD (owner 2026-12-14; was 0.25%), BigInt, at least = >=, rounded up; env configurable and junk-proof", () => {
  assert.equal(K.TEK_MIN_BPS_DEFAULT, 50);
  assert.equal(K.tekThresholdRaw(), 5_000_000n * E18);
  assert.equal(K.wholeTokensLabel(K.tekThresholdRaw()), "5,000,000");
  assert.equal(K.bpsPct(25), "0.25%");
  assert.ok(H.meetsThreshold(5_000_000n * E18, K.tekThresholdRaw()));
  assert.ok(!H.meetsThreshold(5_000_000n * E18 - 1n, K.tekThresholdRaw()), "a wei short does not enter");
  // the 0.1% fee tier is below the TEK tier
  assert.ok(H.meetsThreshold(1_000_000n * E18, H.holderThresholdRaw()) && !H.meetsThreshold(1_000_000n * E18, K.tekThresholdRaw()));
  assert.equal(K.tekMinBps(undefined), 50);
  assert.equal(K.tekMinBps("50"), 50);
  assert.equal(K.tekMinBps("0"), 1);
  assert.equal(K.tekMinBps("99999"), 10_000);
  assert.equal(K.tekMinBps("2.5"), 50);
  assert.equal(K.tekMinBps("-3"), 50);
  assert.equal(K.wholeTokensLabel(K.tekThresholdRaw(33, 10n ** 27n)), "3,300,000");
  assert.equal(K.wholeTokensLabel(1n), "1", "a fraction rounds up, never understates the bar");
});

test("no leak: teaser carries counts only; no address, unsigned, below the bar and a failed balance read all get no list", async () => {
  const A = "0x" + "12".repeat(31);
  const deps = (o) => ({ authorized: async () => true, balance: async () => 6_000_000n * E18, full: async () => SECRET, ...o });

  const t = K.tekTeaser(SECRET, 25);
  assert.deepEqual(Object.keys(t).sort(), ["count", "minBps", "soon", "thresholdRaw", "thresholdTokens", "vetted"]);
  assert.equal(t.count, 2);
  assert.ok(!leaks(t));

  const none = await S.tekAnswer("", deps());
  assert.equal(none.status, 200); assert.equal(none.body.full, undefined); assert.ok(!leaks(none.body));

  const unsigned = await S.tekAnswer(A, deps({ authorized: async () => false }));
  assert.equal(unsigned.status, 401); assert.ok(!leaks(unsigned.body));

  let asked = false;
  const unsignedNoRead = await S.tekAnswer(A, deps({ authorized: async () => false, balance: async () => { asked = true; return 10n ** 30n; } }));
  assert.equal(unsignedNoRead.status, 401); assert.equal(asked, false, "an unsigned request never even reads the balance");

  const below = await S.tekAnswer(A, deps({ balance: async () => 5_000_000n * E18 - 1n }));
  assert.equal(below.status, 403); assert.ok(!leaks(below.body));
  assert.equal(below.body.teaser.thresholdTokens, "5,000,000");

  for (const balance of [async () => null, async () => { throw new Error("rpc down"); }, async () => -1n, async () => "9999999999999999999999999999"]) {
    const r = await S.tekAnswer(A, deps({ balance }));
    assert.equal(r.status, 403, "fail closed"); assert.ok(!leaks(r.body));
  }

  const holder = await S.tekAnswer(A, deps());
  assert.equal(holder.status, 200); assert.equal(holder.body.access, "holder"); assert.ok(leaks(holder.body));
  assert.equal(holder.body.full.vetted[0].note, "private-alpha-note");

  // the owner account reads the list to edit it (signed, no balance needed)
  const owner = await S.tekAnswer(V2.platformRecipient, deps({ balance: async () => 0n }));
  assert.equal(owner.status, 200); assert.equal(owner.body.access, "owner");

  // the configured bar is the one enforced
  process.env.STARKPAD_TEK_MIN_BPS = "100";
  assert.equal((await S.tekAnswer(A, deps())).status, 403, "6M < 1% (10M)");
  delete process.env.STARKPAD_TEK_MIN_BPS;
});

test("no leak by wiring: the route checks the wallet's own signature, never caches, and the page/panel never ship the list", () => {
  const r = src("app/api/starknet/tek/route.ts");
  assert.match(r, /authorized: \(a\) => snConditionAuthorized\(req, a\)/);
  assert.match(r, /"cache-control": "no-store, private"/);
  assert.doesNotMatch(r, /s-maxage|public,/);
  const c = src("lib/server/starknet/conditions.ts");
  assert.match(c, /snKey\(p\.maker\) !== maker \|\| !Number\.isFinite\(exp\) \|\| exp <= now \|\| exp - now > SN_COND_AUTH_MAX_TTL_MS/, "bound to the address, short expiry");
  const p = src("components/starknet/TekSoonPanel.tsx");
  assert.match(p, /usePoll<Answer>\(withBase\("\/api\/starknet\/tek"\)/, "public fetch: no address, teaser only");
  assert.match(p, /"x-sn-cond-auth": header/);
  assert.match(p, /Hold \{pct\} of \$STARKPAD \(\{bar\}\) to enter/);
  assert.match(p, /data-tek-buy>Buy \$STARKPAD</);
  // owner 2026-12-11: the section is named "STARKs Ecosystem" (keys, ids and routes stay "tek")
  assert.match(p, /<h3 id="dp-tek"[^>]*><T>STARKs Ecosystem<\/T><\/h3>/);
  assert.match(p, /<T>Projects reviewed by the STARKPad team, including upcoming ones<\/T>/);
  assert.doesNotMatch(p, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, "no emojis");
  // the board answer (public, CDN-cached) never carries Soon entries
  assert.doesNotMatch(src("app/api/starknet/launches/route.ts"), /tek|SOON_KEY/i);
});

test("owner-only Soon write: the platform account's signature over (id, remove, entry digest, at); others 403; no replay", async () => {
  let now = 1_800_000_000_000;
  const seen = [];
  const deps = (ok) => ({ now: () => now, verify: async (addr, typed, sig) => { seen.push({ addr, typed, sig }); return ok; } });
  const entry = { id: "orbit", name: " Orbit <b>DEX</b> ", description: "Perps on Starknet", website: "orbit.example", x: "@orbitdex", telegram: "", expected: "2027-02", token: "" };

  await assert.rejects(S.setSoon({ entry, at: now, signature: ["0x1"] }, deps(false)), (e) => e.status === 403);
  assert.equal(seen[0].addr, V2.platformRecipient, "checked against STARKPad's owner account only");
  assert.equal(seen[0].typed.primaryType, "SoonMark");
  assert.deepEqual((await S.tekFull(async () => null))?.soon ?? [], [], "a refused signature writes nothing");
  await assert.rejects(S.setSoon({ entry, at: now, signature: ["0x1"] }, deps("unreachable")), (e) => e.status === 503);
  await assert.rejects(S.setSoon({ entry, at: now - 11 * 60_000, signature: ["0x1"] }, deps(true)), /clock/);
  await assert.rejects(S.setSoon({ entry: { ...entry, expected: "soon" }, at: now, signature: ["0x1"] }, deps(true)), /expected date/);
  await assert.rejects(S.setSoon({ entry: { ...entry, website: "javascript:alert(1)" }, at: now, signature: ["0x1"] }, deps(true)), /website/);

  const saved = await S.setSoon({ entry, at: now, signature: ["0x1"] }, deps(true));
  assert.equal(saved.name, "Orbit b DEX /b");
  assert.equal(saved.website, "https://orbit.example/");
  assert.equal(saved.x, "https://x.com/orbitdex");
  assert.equal(seen.at(-1).typed.message.digest, K.soonTypedData("orbit", K.cleanSoon(entry), now).message.digest, "the cleaned entry is what was signed");
  assert.notEqual(K.soonTypedData("orbit", { ...K.cleanSoon(entry), name: "Other" }, now).message.digest, seen.at(-1).typed.message.digest);
  assert.deepEqual((await S.tekFull(async () => null)).soon.map((s) => s.id), ["orbit"]);

  now += 1000;
  await S.setSoon({ id: "orbit", remove: true, at: now, signature: ["0x1"] }, deps(true));
  assert.deepEqual((await S.tekFull(async () => null)).soon, []);
  await assert.rejects(S.setSoon({ entry, at: now - 1000, signature: ["0x1"] }, deps(true)), /older/, "an old signed add can't be replayed after a removal");

  const s = src("lib/server/starknet/tek.ts");
  assert.match(s, /const realDeps: SoonDeps = \{ verify: verifyStarknetTyped, now: Date\.now \}/);
  assert.match(src("app/api/starknet/tek/route.ts"), /setSoon\(\{ entry: body\.entry, id: body\.id, remove: body\.remove, at: body\.at, signature: body\.signature \}\)/, "no deps override from a request");
});

// ── STARKPerps on the TEK slot (owner 2026-12-10: "It needs to be listed here, with the STARKPerps website and Twitter.
// It needs a presentation video, and a highlight on the 0.25% of supply to get the whitelist") ──────────────────────
const G = await import("../lib/starknet/marketGrid.ts");
const tekUi = () => src("components/starknet/TekVettedSection.tsx");
const fnBody = (s, name, next) => { const a = s.indexOf(name); assert.ok(a >= 0, name); return s.slice(a, next ? s.indexOf(next, a + 1) : undefined); };

test("whitelist callout: both numbers from the live teaser (taken together), else 50 bps of the supply (owner 2026-12-14), rounded up", () => {
  const text = (pct, tokens) => `Hold ${pct} of the $STARKPAD supply (${tokens}) to get the TEK whitelist`;
  assert.deepEqual(G.tekWhitelist({ minBps: 25, thresholdTokens: "2,500,000" }), { bps: 25, pct: "0.25%", tokens: "2,500,000", text: text("0.25%", "2,500,000") });
  // the live teaser is what's shown, whatever the bar is set to
  assert.equal(G.tekWhitelist({ minBps: 50, thresholdTokens: "5,000,000" }).text, text("0.5%", "5,000,000"));
  assert.equal(G.tekWhitelist({ minBps: 100, thresholdTokens: "10,000,000" }).text, text("1%", "10,000,000"));
  assert.equal(G.tekWhitelist({ minBps: 25, thresholdTokens: "2,500,001" }).tokens, "2,500,001", "the server's label, not a recomputation");
  // a real teaser, end to end: the server's teaser feeds the callout unchanged
  for (const bps of [25, 33, 50, 100]) {
    const t = K.tekTeaser(null, bps);
    assert.equal(G.tekWhitelist(t).tokens, t.thresholdTokens); assert.equal(G.tekWhitelist(t).pct, K.bpsPct(bps));
  }
  // no teaser yet / failed: the default bar, derived from the supply (never a typed number)
  for (const t of [null, undefined, {}]) assert.equal(G.tekWhitelist(t).text, text("0.5%", "5,000,000"));
  // a junk bar: the default, and the teaser's tokens are dropped with it (never 0.25% beside another bar's tokens)
  for (const minBps of [0, -5, 2.5, NaN, Infinity, 10_001, "50", null]) {
    assert.deepEqual(G.tekWhitelist({ minBps, thresholdTokens: "5,000,000" }), G.tekWhitelist(null), String(minBps));
  }
  // a good bar with a garbled label: the label is derived from that bar (rounded up, as the server does)
  assert.equal(G.tekWhitelist({ minBps: 33, thresholdTokens: "<b>3</b>" }).tokens, K.wholeTokensLabel(K.tekThresholdRaw(33)));
  assert.equal(G.tekWhitelist({ minBps: 1, thresholdTokens: 7 }).tokens, "100,000");
});

test("whitelist callout in the slot: the teaser's numbers, never typed in; accent styling with AA contrast; Buy stays primary", () => {
  const ui = tekUi();
  assert.match(ui, /const wl = tekWhitelist\(teaser\);/);
  assert.match(ui, /const teaser = mine\?\.teaser \?\? pub\.data\?\.teaser \?\? null;/, "the live teaser (signed answer first, then the public poll)");
  const callout = ui.slice(ui.indexOf("data-tek-callout>") - 600, ui.indexOf("to get the TEK whitelist") + 30);
  assert.match(callout, /Hold <strong [^>]*data-tek-pct>\{wl\.pct\}<\/strong> of the \$STARKPAD supply \(<span className="num" data-tek-bar>\{wl\.tokens\}<\/span>\) to get the TEK whitelist/);
  assert.doesNotMatch(callout.slice(callout.indexOf("data-tek-callout")), /0\.25|2,500,000|\b25\b/, "no number typed into the copy");
  assert.match(callout, /border-\[#EC796B\]\/55 bg-\[#EC796B\]\/\[0\.13\] [^"]*text-fg shadow-\[inset_3px_0_0_#EC796B\]/, "accent box");
  assert.match(callout, /text-\[#FFB3A7\]/);
  // AA (4.5:1, normal-size text) against the lightest backdrop the callout can sit on (the slot's two glows at full strength)
  const lum = (c) => { const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const over = (c, a, bg) => c.map((v, i) => v * a + bg[i] * (1 - a));
  const PANEL = over([255, 255, 255], 0.022, [16, 16, 42]), CORAL = [236, 121, 107];
  for (const glow of [over(CORAL, 0.22, PANEL), over([124, 108, 240], 0.2, PANEL), PANEL]) {
    const bg = over(CORAL, 0.13, glow);
    assert.ok(ratio([234, 241, 247], bg) >= 4.5, `text ${ratio([234, 241, 247], bg).toFixed(2)}`);
    assert.ok(ratio([255, 179, 167], bg) >= 4.5, `figure ${ratio([255, 179, 167], bg).toFixed(2)}`);
  }
  // the banner's controls lie on the film: their plate (85% of #07071c) keeps AA even over a pure white frame
  const plate = over([7, 7, 28], 0.85, [255, 255, 255]);
  assert.match(ui, /const ON_FILM = "border border-white\/\[0\.16\] bg-\[#07071c\]\/85 text-fg /);
  for (const [name, c] of [["Watch label", [255, 217, 210]], ["0:34", over([255, 217, 210], 0.85, plate)], ["Website / X / Open beta", [234, 241, 247]]]) assert.ok(ratio(c, plate) >= 4.5, `${name} ${ratio(c, plate).toFixed(2)}`);
  assert.ok(ratio([26, 11, 8], CORAL) >= 4.5, "Buy $STARKPAD label");
  // Buy first and solid; Sign to enter unchanged; the skeleton holds the callout's height while the teaser loads
  const gate = ui.slice(ui.indexOf("data-tek-locked>"), ui.indexOf("data-tek-locked>") + 3000);
  assert.ok(gate.indexOf("data-tek-buy>Buy $STARKPAD") < gate.indexOf('"Sign to enter"'));
  assert.match(gate, /\{!teaser && !pub\.error \? <Skeleton className="h-\[58px\] w-full rounded-xl" \/> : \(\s*<p className="min-h-\[58px\]/);
});

test("STARKPerps entry: locked and open, its site and X in new tabs (noopener), the beta line; static copy, never gated data", () => {
  const ui = tekUi();
  assert.match(ui, /<UpcomingBanner \/>\s*<div className="mt-auto [^\n]*data-tek-locked>/, "locked: for everyone (the upcoming banner, owner 2026-12-13)");
  assert.match(ui, /<UpcomingBanner \/><div className="-mx-1 px-1 lg:h-\[168px\] lg:overflow-y-auto" data-tek-list><TekCards full=\{full\} \/><\/div>/, "open: above the signed list");
  assert.match(ui, /const full = tekUnlocked\(mine\) \? mine!\.full! : null;/, "the list: only the signed answer");
  const perps = fnBody(ui, "const PERPS = {", "/** The team's own sites");
  assert.match(perps, /site: "https:\/\/starkperps\.xyz",/);
  assert.match(perps, /x: "https:\/\/x\.com\/STARKPerps",/);
  assert.match(perps, /note: "Open beta",/);
  assert.match(ui, /const PERPS_REL = "noopener";/);
  const links = ui.match(/<a href=\{PERPS\.(site|x)\}[^>]*>/g) ?? [];
  assert.equal(links.length, 4, "Website + X in the entry, and again under the video");
  for (const a of links) { assert.match(a, / target="_blank" /, a); assert.match(a, / rel=\{PERPS_REL\} /, a); assert.match(a, /aria-label="STARKPerps (website|on X) \(opens [^"]+ in a new tab\)"/, a); }
  const entry = fnBody(ui, "function PerpsShowcase()", "const FOCUSABLE");
  assert.match(entry, /data-tek-perps-link="website"[^>]*>(<[^>]+>)*Website<\/a>/); assert.match(entry, /data-tek-perps-link="x"[^>]*>(<[^>]+>)*X<\/a>/);
  assert.match(entry, /\{PERPS\.note\}/);
  assert.doesNotMatch(fnBody(ui, "/** STARKPerps, the vetted project", "/** The locked slot's backdrop").replace(/starkperps-presentation-banner-full[^"]*/g, ""), /teaser|full\.|\{full|mine|TokenAvatar|dangerouslySetInnerHTML/, "static brand copy only");
  // touch: every control of the entry is 44 px on coarse pointers
  assert.match(ui, /const PILL = "[^"]*\[@media\(pointer:coarse\)\]:min-h-\[44px\] \[@media\(pointer:coarse\)\]:min-w-\[44px\]";/);
  assert.equal((entry.match(/className=\{clsx\(PILL, ON_FILM\)\}/g) ?? []).length, 2, "Website, X (Watch is the whole banner)");
  assert.match(entry, /data-tek-play>/); assert.match(entry, /\[@media\(pointer:coarse\)\]:min-h-\[44px\][^"]*" data-tek-play>/, "the play chip is 44 px tall on touch too");
});

test("film banner: the still at once (sized, small); the whole 34 s film, silent and looping, only in view and never under reduced motion or Save-Data; a press opens it with controls", () => {
  const ui = tekUi();
  const entry = fnBody(ui, "function PerpsShowcase()", "const FOCUSABLE");
  const hook = fnBody(ui, "function usePerpsPreview(", "/** STARKPerps' entry, locked and open");
  const allowed = fnBody(ui, "function previewAllowed()", "/** The film and its still");
  // the banner, the same at every width: a strip, the film whole (the full 16:9 frame, nothing cut, nothing on it), a
  // bar with the controls; no fixed height anywhere, so the slot grows with the film (owner 2026-12-10)
  const shell = entry.match(/<div ref=\{banner\} data-tek-perps data-tek-banner\n\s+className="([^"]*)">/)[1];
  assert.match(shell, /^group relative isolate mb-2\.5 flex w-full shrink-0 flex-col overflow-hidden rounded-xl /); assert.doesNotMatch(shell, /\bh-\[|aspect-|lg:|flex-1/, "no fixed height, no crop, no desktop variant");
  assert.match(entry, /<span className="relative block aspect-video w-full shrink-0 overflow-hidden" data-tek-film>/);
  assert.match(entry, /<span aria-hidden className="block h-12 shrink-0 [^"]*\[@media\(pointer:coarse\)\]:h-\[56px\]" data-tek-bar \/>/, "the controls sit in a bar under the film, never on it, on desktop too");
  assert.match(ui, /const FILM = "pointer-events-none absolute inset-0 h-full w-full select-none object-cover";/);
  const filmBox = entry.slice(entry.indexOf("data-tek-film>"), entry.indexOf("data-tek-bar"));
  assert.doesNotMatch(filmBox, /<a |<button|gradient|data-tek-play|data-tek-scrim/, "nothing is laid on the film");
  assert.doesNotMatch(ui, /SCENE_SHIFT|data-tek-scene|onTimeUpdate|appFrom|appTo|translate-y-\[/, "the desktop scene shift is gone with the crop");
  // the slot itself: as tall as its content from lg up (a floor, not a height); the two cards beside it stretch to the row
  assert.match(ui, /lg:col-span-1 lg:min-h-\[392px\] lg:\[@media\(pointer:coarse\)\]:min-h-\[404px\] p-5/); assert.doesNotMatch(ui, /lg:h-\[392px\]|lg:\[@media\(pointer:coarse\)\]:h-\[404px\]/);
  for (const f of ["components/starknet/FeaturedCard.tsx", "components/starknet/FeaturedSide.tsx"]) assert.match(src(f), /lg:h-auto lg:min-h-\[392px\] lg:\[@media\(pointer:coarse\)\]:h-auto lg:\[@media\(pointer:coarse\)\]:min-h-\[404px\]"/, f);
  // nothing of ours on the film's own lockup and headlines: no second lockup, the tag and seals in the strip above it
  assert.doesNotMatch(ui, /starkperps-lockup|PERPS\.lockup/);
  const strip = entry.slice(entry.indexOf('data-tek-showcase="open"') - 260, entry.indexOf("data-tek-film"));
  assert.ok(entry.indexOf('data-tek-showcase="open"') < entry.indexOf("data-tek-film"), "the strip comes before the film");
  assert.match(strip, /<Seals \/>/); assert.match(strip, /\{PERPS\.tag\}/); assert.doesNotMatch(strip, /absolute/, "in the flow above the film, never laid on it");
  // the still: an <img> with its size (no layout shift), decorative, under a scrim
  const still = entry.match(/<img src=\{withBase\(PERPS\.previewPoster\)\}[^>]*>/)[0];
  for (const a of [/ alt="" /, / width=\{854\} height=\{480\} /, /data-tek-poster/, /className=\{FILM\}/]) assert.match(still, a);
  assert.doesNotMatch(still, /loading="lazy"/, "the still is not deferred");
  assert.ok(entry.indexOf("data-tek-poster") < entry.indexOf("{preview}") && entry.indexOf("{preview}") < entry.indexOf("data-tek-bar"), "still, film, bar");
  // one button over the whole banner; the two links are its siblings, above it, never inside it
  const btn = entry.slice(entry.indexOf("<button ref={watch}"), entry.indexOf("</button>"));
  assert.match(btn, /className="absolute inset-0 z-10 /); assert.doesNotMatch(btn, /<a /);
  assert.match(btn, /\{PERPS\.length\}/, "0:34 on the play chip");
  assert.match(entry, /<span className="pointer-events-none absolute bottom-0 end-0 z-20 [^"]*\[&>a\]:pointer-events-auto" data-tek-perps-actions>/);
  assert.match(entry, /<span className="pointer-events-none relative z-20 flex h-7 [^"]*" data-tek-showcase="open">/, "seals and tag never swallow the press");
  assert.match(entry, /title=\{PERPS\.note\} data-tek-perps-note>[\s\S]{0,260}\{PERPS\.tag\}/); assert.match(ui, /^  tag: "Open beta",$/m);
  // the loop: not in the first render, mounted by the observer, started from script, never the autoplay attribute
  assert.match(entry, /const preview = usePerpsPreview\(banner, watching\);/);
  assert.match(hook, /const \[mounted, setMounted\] = useState\(false\);/); assert.match(hook, /if \(!mounted\) return null;/);
  assert.match(hook, /new IntersectionObserver\(/); assert.match(hook, /\{ threshold: \[0, 0\.5\] \}/);
  assert.match(hook, /seen\.current = !!e && e\.isIntersecting && e\.intersectionRatio >= 0\.5;\n\s+if \(seen\.current && previewAllowed\(\)\) setMounted\(true\);/, "mounted only once half in view, and only where allowed");
  assert.match(hook, /if \(seen\.current && !document\.hidden && !held\.current && previewAllowed\(\)\) \{ v\.muted = true; void v\.play\(\)\.catch\([^\n]*\n\s+else v\.pause\(\);/, "plays in view; paused out of view, in a hidden tab, behind the dialog");
  assert.match(hook, /document\.addEventListener\("visibilitychange", sync\);/); assert.match(hook, /document\.removeEventListener\("visibilitychange", sync\);/); assert.match(hook, /io\.disconnect\(\);/);
  assert.match(hook, /const onMotion = \(\) => \{ if \(!previewAllowed\(\)\) setMounted\(false\);/, "reduced motion turned on: the film is removed");
  assert.match(allowed, /if \(window\.matchMedia\?\.\("\(prefers-reduced-motion: reduce\)"\)\.matches\) return false;/);
  assert.match(allowed, /return !\(c\?\.saveData === true \|\| c\?\.effectiveType === "2g" \|\| c\?\.effectiveType === "slow-2g"\);/);
  const loop = hook.match(/<video [^>]*>/)[0];
  for (const a of [/ muted /, / loop /, / playsInline /, / preload="metadata" /, /poster=\{withBase\(PERPS\.previewPoster\)\}/, / width=\{854\} height=\{480\} /, / aria-hidden /, / tabIndex=\{-1\}/, /className=\{FILM\}/]) assert.match(loop, a);
  assert.doesNotMatch(loop, / controls/);
  assert.match(hook, /<source src=\{withBase\(PERPS\.preview\)\} type="video\/mp4" \/>/);
  assert.equal((ui.match(/PERPS\.preview\b/g) ?? []).length, 1, "the film file is named once, inside the gated <video>");
  assert.match(ui, /^  preview: "\/starkpad\/starkperps-presentation-banner-full\.mp4",$/m); assert.match(ui, /^  previewPoster: "\/starkpad\/starkperps-presentation-banner-full-poster\.webp",$/m);
  // the files (new names: the cropped copy's were already cached at the edge): the whole film, the whole frame, at
  // 854x480, H.264, index first, no audio, 0.9 to 1.6 MB; a still under 30 KB of the same size
  const mp4 = fs.readFileSync(new URL("../public/starkpad/starkperps-presentation-banner-full.mp4", import.meta.url));
  assert.ok(mp4.length >= 900_000 && mp4.length <= 1_600_000, `film ${mp4.length} bytes`);
  for (const old of ["starkperps-presentation-preview.mp4", "starkperps-presentation-preview-poster.webp", "starkperps-presentation-banner.mp4", "starkperps-presentation-banner-poster.webp"]) assert.ok(!fs.existsSync(new URL(`../public/starkpad/${old}`, import.meta.url)), `${old}: the earlier cuts are gone`);
  const boxes = []; for (let o = 0; o + 8 <= mp4.length;) { const n = mp4.readUInt32BE(o); boxes.push(mp4.toString("latin1", o + 4, o + 8)); if (n < 8) break; o += n; }
  assert.equal(boxes[0], "ftyp"); assert.ok(boxes.indexOf("moov") >= 0 && boxes.indexOf("moov") < boxes.indexOf("mdat"), `faststart: ${boxes.join(",")}`);
  const avc1 = mp4.indexOf("avc1", mp4.indexOf("stsd", 0, "latin1"), "latin1");
  assert.ok(avc1 > 0, "H.264"); assert.deepEqual([mp4.readUInt16BE(avc1 + 28), mp4.readUInt16BE(avc1 + 30)], [854, 480]);
  assert.equal(mp4.indexOf("mp4a", 0, "latin1"), -1, "no sound track");
  const mvhd = mp4.indexOf("mvhd", 0, "latin1"); const secs = mp4.readUInt32BE(mvhd + 20) / mp4.readUInt32BE(mvhd + 16);
  assert.ok(secs >= 33.5 && secs <= 34.5, `the whole presentation: ${secs} s`); assert.match(ui, /^  seconds: 34,$/m);
  const poster = fs.readFileSync(new URL("../public/starkpad/starkperps-presentation-banner-full-poster.webp", import.meta.url));
  assert.ok(poster.length <= 30_000, `still ${poster.length} bytes`); assert.equal(poster.toString("latin1", 0, 4), "RIFF"); assert.equal(poster.toString("latin1", 8, 12), "WEBP");
  const vp8 = poster.indexOf("VP8 ", 12, "latin1"); assert.ok(vp8 > 0, "a lossy webp");
  assert.deepEqual([poster.readUInt16LE(vp8 + 14) & 0x3fff, poster.readUInt16LE(vp8 + 16) & 0x3fff], [854, 480], "the still has the film's size");
});

test("presentation video: mounted only after Watch, preload none, muted, playsInline, no autoplay under reduced motion; the files are small and faststart", () => {
  const ui = tekUi();
  const entry = fnBody(ui, "function PerpsShowcase()", "const FOCUSABLE");
  assert.match(entry, /const \[watching, setWatching\] = useState\(false\);/, "nothing until the press");
  assert.match(entry, /onClick=\{\(\) => setWatching\(true\)\} aria-haspopup="dialog"/);
  assert.match(entry, /\{watching && <PerpsVideoDialog onClose=\{closeVideo\} returnFocus=\{watch\} \/>\}/);
  assert.doesNotMatch(entry, /<video|PERPS\.video|PERPS\.poster\b/, "the card itself never references the full video or its poster");
  assert.equal((ui.match(/PERPS\.video/g) ?? []).length, 1); assert.equal((ui.match(/<video /g) ?? []).length, 2, "the dialog's, and the banner's gated loop");
  const dlg = fnBody(ui, "function PerpsVideoDialog(", "/** The locked slot's backdrop");
  const video = dlg.match(/<video [^>]*>/)[0];
  for (const a of [/ controls /, / playsInline /, / preload="none" /, / muted /, /poster=\{withBase\(PERPS\.poster\)\}/, /width=\{1280\} height=\{720\}/]) assert.match(video, a);
  assert.doesNotMatch(ui, /autoPlay|autoplay/, "never autoplay");
  assert.match(dlg, /<source src=\{withBase\(PERPS\.video\)\} type="video\/mp4" \/>/);
  assert.match(dlg, /const still = !!window\.matchMedia\?\.\("\(prefers-reduced-motion: reduce\)"\)\.matches;/);
  assert.match(dlg, /if \(v\) \{ v\.muted = true; if \(!still\) void v\.play\(\)/, "the press starts it muted; reduced motion: the viewer presses play");
  assert.match(dlg, /v\?\.pause\(\);/, "stops on close");
  assert.doesNotMatch(ui, /realmoney/i, "never the real-money cut");
  // the files: a 720p H.264 web copy with its index first (plays before it has fully downloaded), no audio; a small poster
  const mp4 = fs.readFileSync(new URL("../public/starkpad/starkperps-presentation-720p.mp4", import.meta.url));
  assert.ok(mp4.length > 1_500_000 && mp4.length < 3_200_000, `video ${mp4.length} bytes`);
  const boxes = []; for (let o = 0; o + 8 <= mp4.length;) { const n = mp4.readUInt32BE(o); boxes.push(mp4.toString("latin1", o + 4, o + 8)); if (n < 8) break; o += n; }
  assert.equal(boxes[0], "ftyp"); assert.ok(boxes.indexOf("moov") >= 0 && boxes.indexOf("moov") < boxes.indexOf("mdat"), `faststart: ${boxes.join(",")}`);
  const avc1 = mp4.indexOf("avc1", mp4.indexOf("stsd", 0, "latin1"), "latin1"); // the sample entry (ftyp also names the brand)
  assert.ok(avc1 > 0, "H.264"); assert.deepEqual([mp4.readUInt16BE(avc1 + 28), mp4.readUInt16BE(avc1 + 30)], [1280, 720]);
  assert.equal(mp4.indexOf("mp4a", 0, "latin1"), -1, "no sound track");
  const poster = fs.readFileSync(new URL("../public/starkpad/starkperps-presentation-poster.webp", import.meta.url));
  assert.ok(poster.length <= 60_000, `poster ${poster.length} bytes`); assert.equal(poster.toString("latin1", 0, 4), "RIFF"); assert.equal(poster.toString("latin1", 8, 12), "WEBP");
  // same origin: the site CSP's default-src 'self' covers media (no media-src that would narrow it)
  assert.doesNotMatch(src("next.config.js"), /media-src/);
});

test("video dialog: modal, labelled, focus moves in, stays in (guards + focusin) and returns to Watch; Esc, close button and backdrop close it", () => {
  const ui = tekUi();
  const dlg = fnBody(ui, "function PerpsVideoDialog(", "/** The locked slot's backdrop");
  assert.match(dlg, /role="dialog" aria-modal="true" aria-labelledby=\{`\$\{id\}-t`\} aria-describedby=\{`\$\{id\}-d`\}/);
  assert.match(dlg, /<h2 id=\{`\$\{id\}-t`\}[^>]*>STARKPerps presentation<\/h2>/); assert.match(dlg, /<p id=\{`\$\{id\}-d`\}/);
  assert.match(dlg, /closeBtn\.current\?\.focus\(\);\n/, "focus moves to the close button on open");
  assert.match(dlg, /<button ref=\{closeBtn\} type="button" onClick=\{onClose\} aria-label="Close video"/);
  assert.match(dlg, /if \(e\.key === "Escape"\) \{ e\.preventDefault\(\); onClose\(\); \}/);
  assert.match(dlg, /onMouseDown=\{\(e\) => \{ if \(e\.target === e\.currentTarget\) onClose\(\); \}\}/, "a press on the backdrop, not inside");
  // the trap: a guard before and after the dialog sends Tab round; focus that lands outside comes back
  const g1 = dlg.indexOf('<span tabIndex={0} onFocus={wrapTo("last")} data-focus-guard />'), box = dlg.indexOf('role="dialog"'), g2 = dlg.indexOf('<span tabIndex={0} onFocus={wrapTo("first")} data-focus-guard />');
  assert.ok(g1 > 0 && g1 < box && box < g2, "guard, dialog, guard");
  assert.match(dlg, /const FOCUSABLE|querySelectorAll<HTMLElement>\(FOCUSABLE\)/);
  assert.match(ui, /const FOCUSABLE = 'a\[href\], button:not\(\[disabled\]\), video\[controls\], \[tabindex\]:not\(\[tabindex="-1"\]\)';/);
  assert.match(dlg, /if \(box\.current && t && !box\.current\.contains\(t\) && !t\.hasAttribute\("data-focus-guard"\)\) closeBtn\.current\?\.focus\(\);/);
  assert.match(dlg, /document\.addEventListener\("focusin", onFocusIn\);/); assert.match(dlg, /document\.removeEventListener\("focusin", onFocusIn\);/);
  // focus goes back to Watch after the listeners are gone (else the trap would pull it back in)
  const cleanup = dlg.slice(dlg.indexOf("return () => {"), dlg.indexOf("}, [onClose, returnFocus]);"));
  assert.ok(cleanup.indexOf('removeEventListener("focusin"') < cleanup.indexOf("returnFocus.current?.focus();"));
  assert.match(ui, /const closeVideo = useCallback\(\(\) => setWatching\(false\), \[\]\);/, "a stable close: a re-render (the 5-minute poll) never re-runs the open effect");
  assert.match(dlg, /return createPortal\(/, "outside the card's overflow box");
  assert.match(dlg, /document\.body\.style\.overflow = "hidden";/);
});

test("STARKPerps copy is beta only: no real-money words, no emoji, no 'Launchy', in the card or its helpers", () => {
  const files = [tekUi(), fnBody(src("lib/starknet/marketGrid.ts"), "export const TEK_PAIR_NOTE", "export type MarketSort")];
  for (const s of files) {
    assert.doesNotMatch(s, /funded|payout|pay-out|profit[ -]?split|\bUSDC\b|real money|withdraw/i);
    assert.doesNotMatch(s, /launchy/i); assert.doesNotMatch(s, /unipad/i);
    assert.doesNotMatch(s, /\p{Extended_Pictographic}/u);
    assert.doesNotMatch(s, /guarantee|moon|100x|\bAPY\b|\bAPR\b|\bprofits?\b|\bearn/i, "no price or return promise");
  }
});

// Release 7 (2026-12-10) shipped the STARKPerps lockup, video and poster under /brand/, which starkpad.fun redirects to
// /starknet (next.config.js: every first segment outside its short list goes home), so the live card showed them broken.
// Every asset this card loads must sit in a folder starkpad.fun serves.
test("every STARKPerps asset on the TEK card is served on starkpad.fun (not redirected home by the host rule)", () => {
  const cfg = src("next.config.js");
  const m = /source: "\/:page\(\(\?!([^)]+)\)\[\^\/\.\]\+\)\/:rest\*", has: starkpad, destination: "\/starknet"/.exec(cfg);
  assert.ok(m, "the starkpad.fun catch-all rule is where this test expects it");
  const home = new RegExp(`^/(?!${m[1]})[^/.]+/`);
  const card = src("components/starknet/TekVettedSection.tsx");
  const assets = [...card.matchAll(/^\s+(?:video|poster|preview|previewPoster): "([^"]+)",$/gm)].map((x) => x[1]);
  assert.equal(assets.length, 4, "video and poster, the banner's film and its still");
  assert.equal((card.match(/"\/[a-z]+\/[^"]+\.(?:mp4|webp|svg|png|jpg)"/g) ?? []).length, 4, "no asset path outside those keys");
  for (const a of assets) {
    assert.ok(!home.test(a), `${a} would be redirected to /starknet on starkpad.fun`);
    assert.ok(fs.existsSync(new URL(`../public${a}`, import.meta.url)), `${a} exists in public/`);
  }
  assert.ok(home.test("/brand/starkperps-lockup.svg"), "the rule really sends /brand/ home (the bug this guards)");
});

test("holders pill names the bar: Holders with 2.5M $STARKPAD", () => {
  const s2 = src("components/starknet/TekVettedSection.tsx");
  assert.match(s2, />Holders with \{tekShort\(wl\.tokens\)\} \$STARKPAD<\/span>/);
  assert.doesNotMatch(s2, />Holders only</);
  assert.doesNotMatch(s2, /built by the STARKPad team/);
});
