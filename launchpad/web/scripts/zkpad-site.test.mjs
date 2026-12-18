// ZKPad: STARKPad's ZKsync Era launchpad, under /zk (owner 2026-12-08: "we need zk launchpad as well, that comes
// from starkpad"; own name and domain, the domain to be registered later). Pins its name, hosts, paths, the fixed
// chain, the Discover board's pure helpers, and the brand rules on every ZKPad file: no other site's name, no
// emojis, the lineage shown, every unknown a dash.
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const WEB = fileURLToPath(new URL("../", import.meta.url));
const src = (p) => readFileSync(join(WEB, p), "utf8");
function files(dir, out = []) {
  for (const f of readdirSync(join(WEB, dir))) {
    const p = join(dir, f);
    if (statSync(join(WEB, p)).isDirectory()) files(p, out);
    else out.push(p);
  }
  return out;
}
const ZK_FILES = [...files("components/zkpad"), ...files("lib/zkpad"), ...files("app/(zkpad)")];
const code = (p) => src(p).split("\n").map((l, i) => [i + 1, l]).filter(([, l]) => !/^\s*(\/\/|\*|\/\*|\{\/\*)/.test(l));

const Z = await import("../lib/zkpad/site.ts");
const S = await import("../lib/site.ts");
const B = await import("../lib/zkpad/board.ts");

test("the name: ZKPad, by STARKPad, on ZKsync Era mainnet", () => {
  assert.equal(Z.ZKPAD.name, "ZKPad");
  assert.equal(Z.ZKPAD.lineage, "by STARKPad");
  assert.equal(Z.ZKPAD.chainKey, "zksync-mainnet");
  assert.equal(Z.ZKPAD.chainId, 324);
  assert.equal(Z.ZKPAD.home, "/zk");
  assert.match(Z.ZKPAD.title, /^ZKPad - /);
  assert.match(Z.ZKPAD.description, /by STARKPad/);
  for (const v of [Z.ZKPAD.title, Z.ZKPAD.tagline, Z.ZKPAD.description]) assert.doesNotMatch(v, /UniPad|Pad|Launchy|—/);
  // the manifest the pages trade through is the same chain
  const m = JSON.parse(src("lib/generated/zksync-mainnet.json"));
  assert.equal(m.deployment.chainId, Z.ZKPAD.chainId);
  assert.equal(m.deployment.key, Z.ZKPAD.chainKey);
});

test("hosts: one setting (NEXT_PUBLIC_ZKPAD_HOSTS); only plain hostnames count", () => {
  assert.deepEqual(Z.zkpadHosts(""), ["zkpad.localhost"]);
  assert.deepEqual(Z.zkpadHosts(undefined).includes("zkpad.localhost"), true);
  const hosts = Z.zkpadHosts(" zkpad.example , WWW.ZKPAD.EXAMPLE,zkpad.example,*.evil.com,https://x.com,foo/bar,host.com:80,,a,-bad.com,ex ample.com,.com");
  assert.deepEqual(hosts, ["zkpad.localhost", "zkpad.example", "www.zkpad.example"]);
  for (const h of ["zkpad.example", "ZKPAD.EXAMPLE", "www.zkpad.example", "zkpad.example:443", "zkpad.localhost:3995"]) assert.equal(Z.isZkpadHost(h, hosts), true, h);
  for (const h of ["x.zkpad.example", "zkpad.example.evil.com", "notzkpad.example", "starkpad.fun", "unipad.club", "", null, undefined]) assert.equal(Z.isZkpadHost(h, hosts), false, String(h));
  // with nothing set, only the local preview name is ZKPad: no public host turns into it by accident
  for (const h of ["starkpad.fun", "unipad.club", "elysium.unipad.club", "localhost", "127.0.0.1:3991"]) assert.equal(Z.isZkpadHost(h, Z.zkpadHosts("")), false, h);
  assert.equal(S.isZkpadHost, Z.isZkpadHost, "one implementation (lib/site.ts), re-exported");
  // no other site's host test claims ZKPad's local host
  assert.equal(S.isStarkpadHost("zkpad.localhost"), false);
  assert.equal(S.isElyspadHost("zkpad.localhost"), false);
});

test("paths: /zk and everything under it, with or without the basePath; nothing that only starts with zk", () => {
  for (const p of ["/zk", "/zk/", "/zk/launch", "/zk/docs", "/zk/token/0x" + "a".repeat(40), "/launchpad/zk", "/launchpad/zk/launch", "/zk?x=1", "/zk#top", "zk"]) assert.equal(Z.isZkpadPath(p), true, p);
  for (const p of ["/zkx", "/zksync", "/chain/zksync-mainnet", "/launchpad/chain/zksync-mainnet", "/launchpad/tools", "/starknet", "/launchpad/starknet/zkx", "/token/0xzk", "/", "", null, undefined, "/x?y=/zk"]) assert.equal(Z.isZkpadPath(p), false, String(p));
});

test("the name a page shows: ZKPad on every /zk page and on its own hosts; the others unchanged", () => {
  assert.equal(S.siteNameFor("unipad.club", "/launchpad/zk"), "ZKPad");
  assert.equal(S.siteNameFor("unipad.club", "/launchpad/zk/token/0xabc"), "ZKPad");
  assert.equal(S.siteNameFor("starkpad.fun", "/launchpad/zk/launch"), "ZKPad", "a /zk page wears ZKPad's name on STARKPad's host too");
  assert.equal(S.siteNameFor("zkpad.localhost:3995", "/launchpad"), "ZKPad");
  assert.equal(S.siteNameFor("zkpad.localhost", "/launchpad/starknet"), "STARKPad", "a STARKPad page stays STARKPad");
  assert.equal(S.siteNameFor("starkpad.fun", "/launchpad/terminal/0xabc"), "STARKPad");
  assert.equal(S.siteNameFor("unipad.club", "/launchpad/chain/zksync-mainnet"), "UniPad");
  assert.equal(S.siteNameFor("unipad.club", "/launchpad/tools"), "UniPad");
  assert.equal(S.siteNameFor("elysium.unipad.club", "/launchpad"), "ElysPad");
  // lib/site.ts takes no imports (other tests load it as a plain .ts file)
  assert.doesNotMatch(src("lib/site.ts"), /^import /m);
});

test("links and tabs", () => {
  const a = "0x" + "Ab".repeat(20);
  assert.equal(Z.zkTokenHref(a), `/zk/token/${a}`);
  for (const bad of ["", null, undefined, "0x123", a + "0", "javascript:alert(1)", `${a}/../../x`, `${a}?x=1`]) assert.equal(Z.zkTokenHref(bad), null, String(bad));
  assert.deepEqual(Z.ZKPAD_LINKS.map((l) => l.href), ["/zk", "/zk/launch", "/zk/docs"]);
  assert.equal(Z.zkActiveTab("/zk"), "/zk");
  assert.equal(Z.zkActiveTab("/zk/"), "/zk");
  assert.equal(Z.zkActiveTab("/zk/launch"), "/zk/launch");
  assert.equal(Z.zkActiveTab("/zk/launch?x=1"), "/zk/launch");
  assert.equal(Z.zkActiveTab("/zk/docs/"), "/zk/docs");
  assert.equal(Z.zkActiveTab(`/zk/token/${a}`), "/zk", "a token page lights Discover");
  assert.equal(Z.zkActiveTab("/zk/launcher"), "/zk");
  assert.equal(Z.zkActiveTab(null), "/zk");
  // every tab has a page
  for (const l of Z.ZKPAD_LINKS) assert.ok(existsSync(join(WEB, "app/(zkpad)", l.href, "page.tsx")), l.href);
  assert.ok(existsSync(join(WEB, "app/(zkpad)/zk/token/[address]/page.tsx")));
});

test("first paint: STARKPad's material with ZKPad's hue, set before paint by a fixed literal", () => {
  assert.equal(Z.ZKPAD_PREPAINT, "document.documentElement.setAttribute('data-snpad','');document.documentElement.setAttribute('data-zkpad','')");
  const layout = src("app/(zkpad)/zk/layout.tsx");
  assert.match(layout, /dangerouslySetInnerHTML=\{\{ __html: ZKPAD_PREPAINT \}\}/);
  assert.match(layout, /import "\.\/zkpad\.css";/);
  assert.match(layout, /<BrandProvider value=\{ZKPAD\.name\}>/);
  assert.match(layout, /<ZkScope>/);
  // its own icons and link preview, never another site's
  for (const f of ["zkpad-icon.svg", "zkpad-32.png", "zkpad-180.png", "zkpad-512.png"]) {
    assert.ok(existsSync(join(WEB, "public", f)), f);
    assert.ok(layout.includes(`/${f}`), `${f} is named by the layout`);
  }
  assert.doesNotMatch(layout, /unipad|starkpad-(?:og|icon|180|32)/i);
  // the hue: every rule is scoped to ZKPad's own attribute, so no other site's page can pick it up
  const css = src("app/(zkpad)/zk/zkpad.css");
  const selectors = css.replace(/\/\*[\s\S]*?\*\//g, "").split("}").map((b) => b.split("{")[0].trim()).filter((s) => s && !s.startsWith("@"));
  assert.ok(selectors.length >= 4);
  for (const sel of selectors) for (const one of sel.split(",")) assert.match(one.trim(), /\[data-zkpad\]|^\.zk-|^a\.zk-/, `"${one.trim()}" is ZKPad's own`);
  assert.match(css, /--acc-rgb:\s*140 141 252/);
  // the theme component puts both attributes on and takes both off when the visitor leaves
  const theme = src("components/zkpad/ZkpadTheme.tsx");
  for (const a of ["data-snpad", "data-zkpad"]) {
    assert.match(theme, new RegExp(`setAttribute\\("${a}"`), a);
    assert.match(theme, new RegExp(`removeAttribute\\("${a}"`), a);
  }
});

test("the chain is fixed: ZKsync Era or nothing", () => {
  const cp = src("components/ChainProvider.tsx");
  const scope = cp.slice(cp.indexOf("export function ChainScope"), cp.indexOf("export function useApi"));
  assert.match(scope, /if \(!CHAINS\.some\(\(c\) => c\.key === chain\)\) return null;/, "an unserved chain renders nothing (getChain would fall back to another chain)");
  assert.match(scope, /setChain: noop, pickChain: noop/, "nothing inside can change or save the chain");
  const gate = src("components/zkpad/ZkGate.tsx");
  assert.match(gate, /if \(!zkChain\(\)\) \{/);
  assert.match(gate, /data-zk-off/);
  assert.match(gate, /zkChain\(\) \? <ChainScope chain=\{ZKPAD\.chainKey\}>/);
  const zc = src("components/zkpad/zkChain.ts");
  assert.match(zc, /x\.key === ZKPAD\.chainKey/);
  assert.match(zc, /c\.chainId === ZKPAD\.chainId && hasV3\(c\) \? c : null/);
  // every page that reads or trades sits behind the gate
  for (const p of ["app/(zkpad)/zk/page.tsx", "app/(zkpad)/zk/launch/page.tsx", "app/(zkpad)/zk/token/[address]/page.tsx"]) assert.match(src(p), /<ZkGate>/, p);
  // every data URL names the chain itself, never the visitor's last pick
  assert.match(zc, /const q = `chain=\$\{encodeURIComponent\(ZKPAD\.chainKey\)\}`;/);
  for (const fn of ["tokens", "token", "trades", "market"]) assert.match(zc, new RegExp(`${fn}: \\([^\\n]*\\?\\$\\{q\\}`), fn);
  assert.doesNotMatch(zc, /useChain|useApi/, "never the visitor's chain");
  // Next 16: route params are a Promise
  assert.match(src("app/(zkpad)/zk/token/[address]/page.tsx"), /params: Promise<\{ address: string \}>[\s\S]*await params/);
});

test("a launch is shown only after it landed; a trade only after its receipt", () => {
  const form = src("components/zkpad/ZkLaunchForm.tsx");
  // the success panel is filled from the launch call's own return (receipt + Launched event), nowhere else
  const sets = [...form.matchAll(/\bsetDone\(([^)]*)\)/g)].map((m) => m[1].trim());
  assert.deepEqual(sets, ["{ ...r, symbol: common.symbol }"], "one place sets it, from the launch call's result");
  const handler = form.slice(form.indexOf("async function launch()"), form.indexOf("if (!cfg) return null;"));
  assert.ok(handler.indexOf("await launchClient(") > 0 && handler.indexOf("await launchClient(") < handler.indexOf("setDone("), "set after the awaited call");
  for (const c of ["launchClient", "launchCurveClient", "launchAndBuyClient", "launchCurveAndBuyClient"]) assert.match(handler, new RegExp(`await ${c}\\(cfg\\.key, `), c);
  assert.match(handler, /catch \(e\) \{\s*setError\(explainWriteError\(e, cfg\.key\)\);/, "a refused or failed launch shows the reason, never a success");
  assert.match(form, /data-zk-launched/);
  // the launch clients themselves wait for the receipt and read the token from the pad's Launched event
  const exec = src("lib/client/exec.ts");
  assert.match(exec, /export async function launchClient\(/);
  assert.match(exec, /waitForTransactionReceipt|waitReceipt|waitForReceipt/);
  const page = src("components/zkpad/ZkTokenPage.tsx");
  assert.match(page, /filter\(\(t\) => !t\.pending\)/, "pending rows never reach the chart or the list");
  // market swaps only: ZKPad's layout carries no order alerts or runner, so the order-type bar is off here
  assert.match(page, /<TradePanel [^>]*\borders=\{false\}/);
  const panel = src("components/TradePanel.tsx");
  assert.match(panel, /orders = true \}: \{/, "every other page keeps the bar (default on)");
  assert.match(panel, /\{LIVE_ORDERS_ENABLED && orders && <div className="mb-3"><OrderModeBar /);
  assert.match(panel, /setMode\(LIVE_ORDERS_ENABLED && orders \? p\.mode : "market"\);/);
  const zkLayout = src("app/(zkpad)/zk/layout.tsx");
  for (const w of ["OrderAlerts", "InstantRunner", "AiTradeChat"]) assert.equal(zkLayout.includes(w), false, `${w} is not on ZKPad's pages`);
});

test("Discover board: search, order, headline counts", () => {
  const row = (o) => ({ address: "0x" + "1".repeat(40), name: "Alpha", symbol: "ALP", mcapUsd: 0, mcapBase: 0, createdAt: 100, progressBps: 0, graduated: false, mode: "CURVE", stats: null, ...o });
  const a = row({ address: "0x" + "a".repeat(40), name: "Alpha", symbol: "ALP", mcapUsd: 500, createdAt: 100, progressBps: 2500, stats: { volume24hUsd: 10, holders: 3, createdAt: 100 } });
  const b = row({ address: "0x" + "b".repeat(40), name: "Beta", symbol: "BET", mcapUsd: 0, mcapBase: 3, createdAt: 300, progressBps: 9000, stats: { volume24hUsd: null, holders: null, createdAt: 300 } });
  const c = row({ address: "0x" + "c".repeat(40), name: "Gamma coin", symbol: "GAM", mcapUsd: 9000, createdAt: 200, progressBps: 10000, graduated: true, stats: { volume24hUsd: 70, holders: 40, createdAt: 200 } });
  const rows = [a, b, c];
  assert.deepEqual(B.zkFilter(rows, "").map((t) => t.symbol), ["ALP", "BET", "GAM"]);
  assert.deepEqual(B.zkFilter(rows, " gam ").map((t) => t.symbol), ["GAM"]);
  assert.deepEqual(B.zkFilter(rows, "$bet").map((t) => t.symbol), ["BET"]);
  assert.deepEqual(B.zkFilter(rows, "coin").map((t) => t.symbol), ["GAM"]);
  assert.deepEqual(B.zkFilter(rows, "0xAAAA").map((t) => t.symbol), ["ALP"], "an address prefix matches the address, not names");
  assert.deepEqual(B.zkFilter(rows, "zzz"), []);
  assert.deepEqual(B.zkSort(rows, "new").map((t) => t.symbol), ["BET", "GAM", "ALP"]);
  assert.deepEqual(B.zkSort(rows, "top").map((t) => t.symbol), ["GAM", "ALP", "BET"], "an unread market cap sorts last");
  assert.deepEqual(B.zkSort(rows, "volume").map((t) => t.symbol), ["GAM", "ALP", "BET"], "an unread volume sorts last");
  assert.deepEqual(B.zkSort(rows, "progress").map((t) => t.symbol), ["BET", "ALP", "GAM"], "graduated tokens are off the curve: last");
  assert.deepEqual(rows.map((t) => t.symbol), ["ALP", "BET", "GAM"], "sorting never reorders the caller's list");
  assert.deepEqual(B.zkBoardStats(rows), { launches: 3, graduated: 1, volume24hUsd: 80, volumePartial: true });
  assert.deepEqual(B.zkBoardStats([a, c]), { launches: 2, graduated: 1, volume24hUsd: 80, volumePartial: false });
  assert.deepEqual(B.zkBoardStats([b]), { launches: 1, graduated: 0, volume24hUsd: null, volumePartial: false }, "no volume read = unknown, never 0");
  assert.deepEqual(B.zkBoardStats([]), { launches: 0, graduated: 0, volume24hUsd: null, volumePartial: false });
  assert.equal(B.zkProgressPct(a), 25);
  assert.equal(B.zkProgressPct(row({ progressBps: 9999 })), 99, "never rounds up to 100 before it is full");
  assert.equal(B.zkProgressPct(row({ progressBps: 20000 })), 100);
  assert.equal(B.zkProgressPct(c), null, "graduated: no curve progress");
  assert.equal(B.zkProgressPct(row({ mode: "V3LP", progressBps: 5000 })), null);
  assert.equal(B.zkProgressPct(row({ progressBps: NaN })), null);
  assert.equal(B.zkCreated(row({ createdAt: 0, stats: { volume24hUsd: null, holders: null, createdAt: 77 } })), 77);
  assert.equal(B.zkCreated(row({ createdAt: 0, stats: null })), 0);
});

test("no platform-wide totals on the hero (owner 2026-12-08, the rule STARKPad's hero follows): the pad's terms instead", () => {
  const d = src("components/zkpad/ZkDiscover.tsx");
  assert.equal(d.includes("zkBoardStats"), false, "the page does not sum the board");
  const hero = d.slice(d.indexOf("data-zk-terms"), d.indexOf('aria-labelledby="zk-board"'));
  const tiles = [...hero.matchAll(/<ZkFigure k="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(tiles, ["Launch fee", "Trade fee on the curve", "Curve graduates after", "Liquidity lock"]);
  for (const total of ["Launches", "Graduated", "Volume 24h", "Total", "Locked", "Tokens launched"]) assert.equal(tiles.some((t) => t.includes(total)), false, total);
  // every tile is a read of the pad contract, and an unread one is the dash
  for (const f of ["facts.creationFee", "facts.tradeFeeBps", "facts.gradTarget", "facts.minLockSec"]) assert.ok(hero.includes(f), f);
  // the only count on the page is how many rows a search matched
  assert.equal(d.includes("data-zk-count"), false);
  assert.match(d, /list && q\.trim\(\) \? <p [^>]*data-zk-matches/);
});

test("the card's price line: recorded points only, never a made-up line", () => {
  assert.equal(B.zkSparkPath([], 100, 30), null);
  assert.equal(B.zkSparkPath([5], 100, 30), null);
  assert.equal(B.zkSparkPath(null, 100, 30), null);
  assert.equal(B.zkSparkPath([1, NaN, 0, -3], 100, 30), null, "one usable point is not a line");
  assert.equal(B.zkSparkPath([1, 2], 0, 30), null);
  const up = B.zkSparkPath([1, 2, 4], 100, 30);
  assert.equal(up.up, true);
  assert.equal(up.line, "M0 29L50 19.67L100 1");
  assert.equal(up.area, "M0 29L50 19.67L100 1L100 30L0 30Z");
  assert.equal(B.zkSparkPath([4, 2], 100, 30).up, false);
  assert.equal(B.zkSparkPath([3, 3, 3], 100, 30).line, "M0 15L50 15L100 15", "a flat series sits on the middle line");
});

test("brand rules on every ZKPad file: no other site's name, no emoji, no long dash; the lineage is shown", () => {
  assert.ok(ZK_FILES.length >= 20, `found ${ZK_FILES.length} ZKPad files`);
  const bad = [];
  for (const p of ZK_FILES) {
    if (!/\.(tsx?|css)$/.test(p)) continue;
    const text = src(p);
    for (const [n, l] of text.split("\n").map((l, i) => [i + 1, l])) {
      if (/UniPad|Pad|Launchy|unipad\.club|\bIGNITE\b/.test(l)) bad.push(`${p}:${n}: another site's name`);
      if (/—|–/.test(l)) bad.push(`${p}:${n}: a long dash`);
      if (/\p{Extended_Pictographic}/u.test(l.replace(/[©®]/g, ""))) bad.push(`${p}:${n}: a pictograph`);
    }
  }
  assert.deepEqual(bad, []);
  // "by STARKPad" is on the header mark, the hero and the footer
  assert.match(src("components/zkpad/ZkBrand.tsx"), /data-zk-lineage[\s\S]{0,200}ZKPAD\.lineage|ZKPAD\.lineage[\s\S]{0,200}data-zk-lineage/);
  assert.match(src("components/zkpad/ZkDiscover.tsx"), /ZKPAD\.lineage/);
  assert.match(src("components/zkpad/ZkFooter.tsx"), /STARKPad/);
  assert.match(src("components/zkpad/ZkFooter.tsx"), /ZKPAD\.starkpadUrl/);
  // an unknown is the one dash from lib/format, never a typed-in zero or "N/A"
  for (const p of ["components/zkpad/ZkDiscover.tsx", "components/zkpad/ZkTokenPage.tsx", "components/zkpad/ZkLaunchForm.tsx", "components/zkpad/ZkPadFacts.tsx"]) {
    for (const [n, l] of code(p)) assert.doesNotMatch(l, /"N\/A"|"n\/a"|"TBD"|"\?\?\?"|"\$0"|"0\.00"/, `${p}:${n}`);
  }
  // ZKPad's pages take nothing from the shared site layout: their own route group, their own header and footer
  const layout = src("app/(zkpad)/zk/layout.tsx");
  for (const shared of ["@/components/Nav\"", "TrendingBar", "SiteFooter", "BuyTicker", "ReferralPill", "SearchPalette"]) assert.equal(layout.includes(shared), false, shared);
  assert.equal(existsSync(join(WEB, "app/(site)/zk")), false, "no second /zk under the shared site layout");
});

test("external links open safely; nothing on a ZKPad page links to another of our sites except STARKPad", () => {
  for (const p of ZK_FILES.filter((f) => f.endsWith(".tsx"))) {
    const text = src(p);
    for (const m of text.matchAll(/<a\b[^>]*target="_blank"[^>]*>/g)) assert.match(m[0], /rel="noopener noreferrer[^"]*"/, `${p}: ${m[0].slice(0, 80)}`);
    for (const m of text.matchAll(/https?:\/\/[a-z0-9.-]+/gi)) assert.ok(["https://starkpad.fun", "http://www.w3.org"].includes(m[0]), `${p}: ${m[0]}`);
  }
  assert.equal(Z.ZKPAD.starkpadUrl, "https://starkpad.fun");
});

test("link previews and metadataBase are absolute on starkpad.fun (or ZKPad's own domain), never the root layout's base", () => {
  const layout = src("app/(zkpad)/zk/layout.tsx");
  assert.match(layout, /const ORIGIN = OWN_HOST \? `https:\/\/\$\{OWN_HOST\}` : STARKPAD_ORIGIN;/);
  assert.match(layout, /const CARD = `\$\{ORIGIN\}\$\{withBase\("\/zkpad-512\.png"\)\}`;/);
  assert.match(layout, /metadataBase: new URL\(`\$\{ORIGIN\}\$\{withBase\("\/"\)\}`\)/);
  assert.match(layout, /images: \[\{ url: CARD,/);
  assert.match(layout, /images: \[CARD\]/);
  assert.equal(/unipad|0xvault/i.test(layout.replace(/^\s*\/\/.*$/gm, "")), false, "no other site's host in the layout code");
});
