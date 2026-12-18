// app/api/token/[address]/route.ts: a cold read gets a time budget. Past it, the token's Discover feed entry answers
// (partial) while the read keeps filling the cache; a token not on the feed waits for the read (never a false 404).
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

const ROUTE = readFileSync(new URL("../app/api/token/[address]/route.ts", import.meta.url), "utf8");
const TOKEN = "0x593541Efe931CB95A1a0DAE42B166bBBe972Bac1";
const js = (src) => `data:text/javascript,${encodeURIComponent(src)}`;
const G = "globalThis.__tokRoute";
const stubs = {
  "next/server": new URL("../node_modules/next/server.js", import.meta.url).href,
  "@/lib/server/swr": js(`export const swr = (_k, _f, _s, load) => load();`),
  "@/lib/server/read": js(`export const getToken = (...a) => ${G}.getToken(...a);`),
  "@/lib/server/arcLauncherRead": js(`export const arcLauncherSummary = (...a) => ${G}.arc(...a);`),
  "@/lib/server/moveRead": js(`export const isMoveChain = () => false; export const getMove = async () => null;`),
  "@/lib/server/apiError": js(`export const callerIp = () => "t"; export const apiFail = (_s, e) => Response.json({ error: String(e) }, { status: 502 });`),
  "@/lib/server/comments": js(`export const rateLimit = () => true;`),
  "@/lib/chains": js(`export const DEFAULT_CHAIN = "arc-mainnet";`),
  "@/lib/server/cdnCache": js(`export const cdnHeaders = () => ({ "cache-control": "public, s-maxage=5" });`),
  "@/lib/server/scanner": js(`export const lpPlatformCustody = (...a) => (${G}.custody ?? (async () => null))(...a);`),
  "@/lib/server/multichainHome": js(`export const multichainHomeSummary = async () => null;`),
  "@/lib/server/discover": js(`export const discoverAnswer = () => ${G}.feed();`),
  "@/lib/server/aptos/resetState": js(`export const aptosResetState = async () => null;`),
  "@/lib/unlistedTokens": js(`export const isUnlisted = () => false;`),
};
let src = stripTypeScriptTypes(ROUTE).replace("const BUDGET_MS = 3_000;", "const BUDGET_MS = 50;");
for (const [spec, url] of Object.entries(stubs)) src = src.replaceAll(`from "${spec}"`, `from ${JSON.stringify(url)}`);
const { GET } = await import(js(src));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const full = { address: TOKEN, symbol: "TEST2", priceUsd: 2, lpMode: "lock" };
const feedTok = { address: TOKEN, symbol: "TEST2", priceUsd: 1, lpMode: "burn", chain: "arc-mainnet", family: "evm", href: "/token/x", baseSymbol: "USDC", stats: {}, hot: {}, trend: {} };
const call = () => GET(new Request(`https://unipad.club/launchpad/api/token/${TOKEN}?chain=arc-mainnet`), { params: Promise.resolve({ address: TOKEN }) });

test("the budget is 3 s", () => assert.match(ROUTE, /const BUDGET_MS = 3_000;/));

test("a read inside the budget answers in full, cacheable", async () => {
  globalThis.__tokRoute = { arc: async () => full, getToken: async () => null, feed: async () => ({ tokens: [feedTok] }) };
  const r = await call();
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.deepEqual(j, { token: full });
  assert.match(r.headers.get("cache-control"), /s-maxage/);
});

test("a cold read past the budget: the feed entry answers at once, partial and uncached, without card-only fields", async () => {
  let finished = false;
  globalThis.__tokRoute = { arc: async () => { await sleep(400); finished = true; return full; }, getToken: async () => null, feed: async () => ({ tokens: [feedTok] }) };
  const t0 = Date.now();
  const r = await call();
  assert.ok(Date.now() - t0 < 300, "did not wait for the slow read");
  const j = await r.json();
  assert.equal(j.partial, true);
  assert.equal(j.token.symbol, "TEST2");
  for (const k of ["chain", "family", "href", "baseSymbol", "stats", "hot", "trend"]) assert.ok(!(k in j.token), `${k} dropped`);
  assert.equal(r.headers.get("cache-control"), "no-store");
  await sleep(500);
  assert.ok(finished, "the read kept going behind the answer");
});

test("not on the feed: waits for the read, so a slow real token is never a false 404", async () => {
  globalThis.__tokRoute = { arc: async () => { await sleep(150); return full; }, getToken: async () => null, feed: async () => ({ tokens: [] }) };
  const r = await call();
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { token: full });
});

test("a read that fails fast still reports the failure, not a partial", async () => {
  globalThis.__tokRoute = { arc: async () => null, getToken: async () => { throw new Error("rpc down"); }, feed: async () => ({ tokens: [] }) };
  assert.equal((await call()).status, 502);
});

test("a slow LP-custody read is capped at 400 ms (it was the whole cold answer after a deploy)", async () => {
  assert.match(ROUTE, /setTimeout\(\(\) => r\(null\), 400\)/);
  globalThis.__tokRoute = { arc: async () => null, getToken: async () => ({ ...full, lpMode: "lock" }), feed: async () => ({ tokens: [] }), custody: () => sleep(2_000).then(() => true) };
  const t0 = Date.now();
  const r = await call();
  assert.ok(Date.now() - t0 < 1_000, `answered in ${Date.now() - t0} ms`);
  const j = await r.json();
  assert.equal(j.token.symbol, "TEST2");
  assert.equal(j.token.lpPlatformHeld, undefined, "unread: left as read today");
  globalThis.__tokRoute.custody = async () => true;
  assert.equal((await (await call()).json()).token.lpPlatformHeld, true, "a read that lands in time still sets it");
});

// ── Token-page weight (2026-11-11): what left the first load must not come back ─────────────────────────────────────
// Measured live on a throttled phone (1.6 Mbps, 4x CPU) the token pages shipped 1.0-1.2 MB of JS before the price showed
// (5.5-6.2 s). These modules are needed only after a user action or on one network, so they load on demand.
const readSrc = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, "");
const staticImport = (code, mod) => new RegExp(`^import [^;]*from "${mod.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}";`, "m").test(code);

test("trade boxes: the Limit/Advanced tickets and the Uni-pair buy load on demand (no static import)", () => {
  for (const f of ["components/TradePanel.tsx", "components/arc/ArcVenueTrade.tsx"]) {
    const code = readSrc(f);
    for (const mod of ["@/components/orders/LimitOrderTicket", "@/components/orders/ConditionTicket", "@/lib/client/uniPairBuy", "@/components/arc/UniPairUsdcBuy"]) {
      // a type-only import is erased at build time and costs nothing
      assert.ok(!new RegExp(`^import (?!type )[^;]*from "${mod}";`, "m").test(code), `${f} statically imports ${mod}`);
    }
    assert.match(code, /from "@\/components\/orders\/LazyTickets"/, `${f} takes the tickets from LazyTickets`);
  }
  const lazy = readSrc("components/orders/LazyTickets.tsx");
  assert.match(lazy, /dynamic\(\(\) => import\("\.\/LimitOrderTicket"\)/);
  assert.match(lazy, /dynamic\(\(\) => import\("\.\/ConditionTicket"\)/);
});

test("chain pages: the Elysium market loads only where it renders, and framer's light m component is used", () => {
  const code = readSrc("app/(site)/chain/[key]/page.tsx");
  assert.ok(!staticImport(code, "@/components/elysium/ElysiumMarket"), "chain page statically imports ElysiumMarket (~190 KB gz on every chain page)");
  assert.match(code, /dynamic\(\(\) => import\("@\/components\/elysium\/ElysiumMarket"\)/);
  assert.ok(!/import \{[^}]*\bmotion\b[^}]*\} from "framer-motion"/.test(code), "full `motion` (46 KB gz) instead of the LazyMotion `m`");
});

// First-load JS per token route, from the build's own route stats (next build writes diagnostics/route-bundle-stats.json).
// Ceilings = the v437 build (2026-11-11 15:31: token 1919, terminal 1779, chain 1162 KB raw; was 2087 / 1905 / 1770
// before these cuts) plus ~2-3% headroom: a route that grows back past it fails.
// No build on disk: reported as SKIPPED, never as a pass.
const CEILING_KB = { "/token/[address]": 1960, "/terminal/[address]": 1820, "/chain/[key]": 1200 };
const statsFile = [process.env.NEXT_DIST_DIR, ".next-fly", ".next"].filter(Boolean)
  .map((d) => new URL(`../${d}/diagnostics/route-bundle-stats.json`, import.meta.url))
  .filter((u) => existsSync(u)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
test("token routes stay under their first-load JS ceilings", { skip: statsFile ? false : "no build stats on disk (run next build)" }, () => {
  const stats = JSON.parse(readFileSync(statsFile, "utf8"));
  for (const [route, kb] of Object.entries(CEILING_KB)) {
    const r = stats.find((x) => x.route === route);
    assert.ok(r, `${route} missing from ${statsFile.pathname}`);
    const got = Math.round(r.firstLoadUncompressedJsBytes / 1024);
    assert.ok(got <= kb, `${route} first-load JS ${got} KB > ceiling ${kb} KB (${statsFile.pathname})`);
  }
});

test("every page: the app-fee loader does not pull the Arc bundle module into the shared first load", () => {
  const code = readSrc("lib/client/appFeeLive.ts");
  assert.ok(!/^import [^;]*from "@\/lib\/arcBundle";/m.test(code), "appFeeLive statically imports lib/arcBundle (~19 KB gz on every page)");
  assert.match(code, /import\("@\/lib\/arcBundle"\)/);
});

test("token page: below-the-fold cards mount when they near the viewport (their code and reads wait for a scroll)", () => {
  const code = readSrc("app/(site)/token/[address]/TokenPageClient.tsx");
  for (const c of ["CreatorFeesEvm", "DeployerBundlePanel", "TaxCollectCard", "MultiChainPanel", "CircleChainsPanel", "UnipadOnElysium", "KycApplyPanel", "GetListedPanel", "AllowlistPanel", "RewardsPanel", "CommunityRewards", "IndexabilityPanel"]) {
    assert.match(code, new RegExp(`<WhenVisible[^>]*>\\s*<${c}\\b`), `${c} renders outside <WhenVisible>`);
  }
});

test("token page: the EVM/Arc trade boxes and Arc cards are their own chunks (another launchpad's Elysium token never loads them)", () => {
  const code = readSrc("app/(site)/token/[address]/TokenPageClient.tsx");
  for (const [mod, name] of [["@/components/TradePanel", "TradePanel"], ["@/components/arc/ArcVenueTrade", "ArcVenueTrade"], ["@/components/arc/ArcSplitClaim", "ArcSplitClaim"], ["@/components/arc/TokenHubStrip", "TokenHubStrip"], ["@/components/arc/TaxCollectCard", "TaxCollectCard"], ["@/components/arc/CommunityTreasuryCard", "CommunityTreasuryCard"]]) {
    assert.ok(!staticImport(code, mod), `page.tsx statically imports ${name}`);
    assert.match(code, new RegExp(`import\\("${mod.replace(/\//g, "\\/")}"\\)`), `${name} is not loaded through import()`);
  }
  // the phone's sticky Buy/Sell bar scrolls to #trade: the anchor stays in the static markup, outside the chunk
  assert.match(code, /<div id="trade"/);
  // and every token except another launchpad's Elysium token starts the trade chunks at mount
  assert.match(code, /if \(elysWanted && elys\?\.kind !== "pad"\) return;\s*void loadTradePanel\(\); void loadArcVenueTrade\(\);/);
});

test("token page: the first screen comes from the server (seeded polls), briefly and never as live", () => {
  const lay = readSrc("app/(site)/token/[address]/layout.tsx");
  assert.match(lay, /<PollSeed seed=\{seed\}><ElysSeedProvider value=\{elysSeed\}>\{children\}<\/ElysSeedProvider><\/PollSeed>/, "the token page no longer seeds its polls");
  const seed = readSrc("app/(site)/token/[address]/seed.ts");
  assert.match(seed, /const SEED_WAIT_MS = \d{2,3};/, "the seed wait must stay well under a second (a miss sends no seed)");
  // the same URLs the page polls, so the server render and the first client render agree
  assert.match(seed, /withBase\(`\/api\/token\/\$\{address\}\?chain=\$\{chain\}`\)/);
  const poll = readSrc("lib/client/poll.ts");
  assert.match(poll, /seed \? \{ data: seed\.data as T, error: "", loading: false, stale: true, updatedAt: seed\.at \} : EMPTY/, "a seed must be shown as stale and revalidated");
});

// v440-v442: the seed awaited in an async page UNDER loading.tsx flushed the skeleton first and streamed the header at the
// END of the document, behind the RSC payload (throttled phone: UNIPAD/AMC price 1.0 s -> 4.5-5.6 s). The seed is awaited
// in the layout (above the boundary) on document loads only, and the page stays synchronous so nothing suspends ahead of it.
test("token route: a direct load awaits the seed above the boundary; an in-app tap (RSC) never waits on it; the page is synchronous", () => {
  const lay = readSrc("app/(site)/token/[address]/layout.tsx");
  assert.match(lay, /const direct = h\.get\("rsc"\) !== "1";/, "the layout must tell a tap (RSC request) from a document load");
  assert.match(lay, /direct \? await Promise\.all\(\[seedFor\(/, "only a document load may wait on the seed");
  const page = readSrc("app/(site)/token/[address]/page.tsx");
  assert.ok(!/async function|await /.test(page), "the token page went async again: it suspends under loading.tsx and the header streams last");
  assert.match(page, /^import TokenPageClient from "\.\/TokenPageClient";$/m);
});
